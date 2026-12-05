/**
 * One Durable Object, one DuckDB database.
 *
 * The object owns the module, the connection, the database image and the quack
 * server. It is the only thing that touches the engine; the Worker in
 * `worker.ts` is a router.
 *
 * Two protocols arrive here:
 *
 * - `/quack` — opaque bytes from the quack protocol. The object hands them to
 *   `DuckDB.quackHandle`, which creates the server on first use and checks the
 *   quack token *inside* the protocol.
 * - `/token`, `/query`, `/flush` — the host's own admin surface. The Worker has
 *   already checked `ADMIN_TOKEN`; these are not exposed to the public.
 *
 * Persistence is the image: `DuckDB.snapshot()` checkpoints and returns the
 * database file's bytes. It is chunked into Durable Object storage (128 KiB
 * value limit) and reassembled on the next cold start. A write through quack
 * schedules an alarm rather than checkpointing on every protocol message, so a
 * long conversation is not a checkpoint per frame.
 */

import { DurableObject } from "cloudflare:workers";
import { tableFromIPC } from "apache-arrow";
import { DuckDB } from "./duckdb-wasm/bindings.ts";
import type { Env } from "./env.ts";

/** The one path the database is opened at. It is also the snapshot key. */
const DB_PATH = "/data/proof.duckdb";

/** Durable Object values are capped at 128 KiB; leave room for the key. */
const CHUNK_BYTES = 96 * 1024;

/** How long a write may wait before the alarm checkpoints it. */
const PERSIST_DELAY_MS = 1_500;

const DEFAULT_MAX_ROWS = 1_000;

export class DuckDBObject extends DurableObject<Env> {
  #db: DuckDB | null = null;
  #token: string | null = null;
  #ready: Promise<void> | null = null;

  /** Create the module, restore the image, and make sure the schema exists. */
  async #init(): Promise<void> {
    const db = await DuckDB.create();

    const chunks = (await this.ctx.storage.get<number>("image:chunks")) ?? 0;
    if (chunks > 0) {
      const parts: Uint8Array[] = [];
      for (let i = 0; i < chunks; i++) {
        const chunk = await this.ctx.storage.get<ArrayBuffer>(`image:${i}`);
        if (chunk) parts.push(new Uint8Array(chunk));
      }
      const total = parts.reduce((n, part) => n + part.byteLength, 0);
      if (total > 0) {
        const image = new Uint8Array(total);
        let offset = 0;
        for (const part of parts) {
          image.set(part, offset);
          offset += part.byteLength;
        }
        db.restore({ [DB_PATH]: image });
      }
    }

    // With no restored image, `open` clones the blank seed database. With one,
    // it opens what we just restored.
    db.open(DB_PATH);
    db.query(
      "CREATE TABLE IF NOT EXISTS proof (id BIGINT, note VARCHAR, created_at TIMESTAMP DEFAULT current_timestamp)",
    );

    let token = await this.ctx.storage.get<string>("quack:token");
    if (!token) {
      token = randomHex(32);
      await this.ctx.storage.put("quack:token", token);
    }

    this.#token = token;
    this.#db = db;

    // First boot: the seed is blank, so persist the schema we just created.
    if (chunks === 0) await this.#persist(db);
  }

  async #ensure(): Promise<DuckDB> {
    if (!this.#ready) {
      this.#ready = this.#init().catch((error) => {
        // Do not cache a failed boot: a transient error would otherwise make
        // the object permanently unusable.
        this.#ready = null;
        this.#db = null;
        throw error;
      });
    }
    await this.#ready;
    return this.#db!;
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
    const db = await this.#ensure();
    const body = new Uint8Array(await request.arrayBuffer());
    const peer = request.headers.get("x-peer") ?? "unknown";
    let response: Uint8Array;
    try {
      response = db.quackHandle(body, peer, this.#token!);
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
    await this.#ensure();
    const host = url.searchParams.get("host") ?? "localhost:8787";
    const secure = url.searchParams.get("secure") === "1";
    // `quack:` addresses are `host:port`; add the default port when the host
    // did not carry one (a workers.dev hostname does not).
    const endpoint = host.includes(":") ? host : `${host}:${secure ? 443 : 80}`;
    const address = `quack:${endpoint}`;
    const token = this.#token!;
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
    const db = await this.#ensure();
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
      const ipc = body.async ? await db.queryAsync(body.sql) : db.query(body.sql);
      const result = decode(ipc, maxRows);
      // A host statement is a complete unit; checkpoint it now.
      const persisted = await this.#persist(db);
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
    const db = await this.#ensure();
    return json({ persisted: await this.#persist(db) });
  }

  /** Ask the alarm to checkpoint soon. Overwrites any pending alarm. */
  #schedulePersist(): void {
    void this.ctx.storage.setAlarm(Date.now() + PERSIST_DELAY_MS).catch(() => {});
  }

  async alarm(): Promise<void> {
    const db = await this.#ensure();
    if (!(await this.#persist(db))) this.#schedulePersist();
  }

  /**
   * Checkpoint and store the image in chunks.
   *
   * Returns false rather than throwing when the checkpoint cannot run — most
   * often because a quack transaction is still open. The alarm reschedules.
   */
  async #persist(db: DuckDB): Promise<boolean> {
    try {
      const image = db.snapshot()[DB_PATH];
      if (!image) return true;
      const count = Math.ceil(image.byteLength / CHUNK_BYTES);
      for (let i = 0; i < count; i++) {
        const slice = image.slice(i * CHUNK_BYTES, (i + 1) * CHUNK_BYTES);
        await this.ctx.storage.put(`image:${i}`, slice.buffer as ArrayBuffer);
      }
      const previous = (await this.ctx.storage.get<number>("image:chunks")) ?? 0;
      await this.ctx.storage.put("image:chunks", count);
      for (let i = count; i < previous; i++) await this.ctx.storage.delete(`image:${i}`);
      return true;
    } catch {
      return false;
    }
  }
}

function randomHex(bytes: number): string {
  const buffer = crypto.getRandomValues(new Uint8Array(bytes));
  return Array.from(buffer, (byte) => byte.toString(16).padStart(2, "0")).join("");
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
