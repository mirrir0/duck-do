/**
 * One Durable Object, one DuckDB database.
 *
 * The object owns a `DuckDBStore` and adds what a Durable Object needs: routes
 * and an alarm. The store does the engine work; see `store.ts`.
 *
 * Two protocols arrive here:
 *
 * - `/quack` — opaque bytes from the quack protocol. The store hands them to
 *   `DuckDB.quackHandle`, which creates the server on first use and checks the
 *   quack token *inside* the protocol.
 * - `/token`, `/query`, `/flush` — the host's own admin surface. The Worker has
 *   already checked `ADMIN_TOKEN`; these are not exposed to the public.
 */

import { DurableObject } from "cloudflare:workers";
import { tableFromIPC } from "apache-arrow";
import { DuckDBStore } from "./store.ts";
import type { Env } from "./env.ts";

/** The one path the database is opened at. It is also the snapshot key. */
const DB_PATH = "/data/proof.duckdb";

/** How long a write may wait before the alarm checkpoints it. */
const PERSIST_DELAY_MS = 1_500;

const DEFAULT_MAX_ROWS = 1_000;

export class DuckDBObject extends DurableObject<Env> {
  #store: DuckDBStore | null = null;
  #schema = false;
  #ready: Promise<DuckDBStore> | null = null;

  #storeFor(): DuckDBStore {
    this.#store ??= new DuckDBStore({ storage: this.ctx.storage, path: DB_PATH });
    return this.#store;
  }

  async #ensure(): Promise<DuckDBStore> {
    if (!this.#ready) {
      this.#ready = (async () => {
        const store = this.#storeFor();
        const db = await store.open();
        if (!this.#schema) {
          db.query(
            "CREATE TABLE IF NOT EXISTS proof (id BIGINT, note VARCHAR, created_at TIMESTAMP DEFAULT current_timestamp)",
          );
          this.#schema = true;
          await store.persist();
        }
        return store;
      })().catch((error) => {
        // Do not cache a failed boot: a transient error would otherwise make
        // the object permanently unusable.
        this.#ready = null;
        throw error;
      });
    }
    return this.#ready;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    try {
      switch (url.pathname) {
        case "/quack":
          return await this.#quack(request);
        case "/token":
          return await this.#tokenInfo(url);
        case "/query":
          return await this.#query(request);
        case "/flush":
          return await this.#flush();
        default:
          return json({ error: "not found" }, 404);
      }
    } catch (error) {
      return json({ error: error instanceof Error ? error.message : String(error) }, 500);
    }
  }

  /** One quack protocol request in, one response out. */
  async #quack(request: Request): Promise<Response> {
    const store = await this.#ensure();
    const body = new Uint8Array(await request.arrayBuffer());
    const peer = request.headers.get("x-peer") ?? "unknown";
    let response: Uint8Array;
    try {
      response = await store.quackHandleAsync(body, peer);
    } catch (error) {
      return json({ error: error instanceof Error ? error.message : String(error) }, 500);
    }
    // The conversation may still be mid-transaction; checkpoint on the alarm,
    // not here. A failed checkpoint is retried by the alarm handler.
    this.#schedulePersist();
    return new Response(response, {
      status: 200,
      headers: { "content-type": "application/vnd.duckdb" },
    });
  }

  /** The quack address and token a local DuckDB needs. Admin-only. */
  async #tokenInfo(url: URL): Promise<Response> {
    const store = await this.#ensure();
    const host = url.searchParams.get("host") ?? "localhost:8787";
    const secure = url.searchParams.get("secure") === "1";
    // `quack:` addresses are `host:port`; add the default port when the host
    // did not carry one (a workers.dev hostname does not).
    const endpoint = host.includes(":") ? host : `${host}:${secure ? 443 : 80}`;
    const address = `quack:${endpoint}`;
    const token = await store.token();
    const attach = `ATTACH '${address}' AS remote (TYPE quack, TOKEN '${token}');`;
    return json({
      address,
      token,
      attach,
      local: [
        "INSTALL quack;",
        "LOAD quack;",
        attach,
        "SELECT * FROM remote.proof ORDER BY id;",
      ].join("\n"),
    });
  }

  /** Run SQL through the host's own connection and return rows as JSON. */
  async #query(request: Request): Promise<Response> {
    const store = await this.#ensure();
    let body: { sql?: string; async?: boolean };
    try {
      body = (await request.json()) as { sql?: string; async?: boolean };
    } catch {
      return json({ error: "expected a JSON body: { sql, async? }" }, 400);
    }
    if (!body.sql || typeof body.sql !== "string") {
      return json({ error: "`sql` is required" }, 400);
    }

    const maxRows = Number(this.env.MAX_ROWS ?? DEFAULT_MAX_ROWS) || DEFAULT_MAX_ROWS;
    const started = Date.now();
    try {
      const ipc = body.async ? await store.queryAsync(body.sql) : store.query(body.sql);
      const result = decode(ipc, maxRows);
      // A host statement is a complete unit; checkpoint it now.
      const persisted = await store.persist();
      return json({ ...result, elapsedMs: Date.now() - started, persisted });
    } catch (error) {
      return json(
        { error: error instanceof Error ? error.message : String(error), elapsedMs: Date.now() - started },
        400,
      );
    }
  }

  /** Force a checkpoint and a write to storage. Admin-only. */
  async #flush(): Promise<Response> {
    const store = await this.#ensure();
    return json({ persisted: await store.persist() });
  }

  /** Ask the alarm to checkpoint soon. Overwrites any pending alarm. */
  #schedulePersist(): void {
    void this.ctx.storage.setAlarm(Date.now() + PERSIST_DELAY_MS).catch(() => {});
  }

  async alarm(): Promise<void> {
    const store = await this.#ensure();
    if (!(await store.persist())) this.#schedulePersist();
  }
}

function json(body: unknown, status = 200): Response {
  return new Response(`${JSON.stringify(body, null, 2)}\n`, {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

/** Arrow IPC → the JSON shape `POST /query` returns. */
function decode(
  ipc: Uint8Array,
  maxRows: number,
): { columns: string[]; rows: unknown[][]; truncated: boolean } {
  if (ipc.byteLength === 0) return { columns: [], rows: [], truncated: false };
  const table = tableFromIPC(ipc);
  const columns = table.schema.fields.map((field) => field.name);
  const truncated = table.numRows > maxRows;
  const rows: unknown[][] = [];
  let seen = 0;
  for (const row of table) {
    if (seen++ >= maxRows) break;
    rows.push(columns.map((name) => jsonValue((row as Record<string, unknown>)[name])));
  }
  return { columns, rows, truncated };
}

function jsonValue(value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (ArrayBuffer.isView(value)) return Array.from(value as unknown as ArrayLike<number>);
  if (value && typeof value === "object") return String(value);
  return value;
}
