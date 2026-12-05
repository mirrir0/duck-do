/**
 * The Worker is a router. The database lives in `DuckDBObject`.
 *
 * Public:
 *   POST /quack   — the quack protocol. Authorised by the quack token inside
 *                   the protocol, not by `ADMIN_TOKEN`.
 *
 * Admin (`Authorization: Bearer $ADMIN_TOKEN`):
 *   GET  /token   — the quack address and token a local DuckDB needs
 *   POST /query   — { sql, async? } -> { columns, rows }
 *   POST /flush   — checkpoint and persist now
 *
 *   GET  /        — what this is
 *   GET  /health  — liveness
 */

import type { Env } from "./env.ts";

export { DuckDBObject } from "./do.ts";

/** All requests share one object, and therefore one database. */
const OBJECT_NAME = "default";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/") return landing();
    if (url.pathname === "/health") return json({ ok: true });

    const stub = env.DUCKDB.get(env.DUCKDB.idFromName(OBJECT_NAME));

    if (url.pathname === "/quack") {
      if (request.method !== "POST") return json({ error: "use POST" }, 405);
      // The quack token is checked by the server inside the protocol. The
      // Worker must not add its own check here: a quack client has no
      // `ADMIN_TOKEN`.
      const headers = new Headers(request.headers);
      headers.set("x-peer", request.headers.get("cf-connecting-ip") ?? "unknown");
      return stub.fetch(
        new Request(new URL("/quack", url), {
          method: "POST",
          headers,
          body: await request.arrayBuffer(),
        }),
      );
    }

    if (url.pathname === "/token") {
      if (!authorized(request, env)) return unauthorized();
      const target = new URL("/token", url);
      target.searchParams.set("host", url.host);
      target.searchParams.set("secure", url.protocol === "https:" ? "1" : "0");
      return stub.fetch(new Request(target));
    }

    if (url.pathname === "/query" || url.pathname === "/flush") {
      if (!authorized(request, env)) return unauthorized();
      return stub.fetch(
        new Request(new URL(url.pathname, url), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: await request.arrayBuffer(),
        }),
      );
    }

    return json({ error: "not found" }, 404);
  },
} satisfies ExportedHandler<Env>;

function authorized(request: Request, env: Env): boolean {
  const expected = env.ADMIN_TOKEN;
  if (!expected) return false;
  const header = request.headers.get("authorization") ?? "";
  const given = header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
  return timingSafeEqual(given, expected);
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return difference === 0;
}

function landing(): Response {
  return json({
    name: "duck-do",
    duckdb: "2.0.1",
    what: "A DuckDB database in a Durable Object, reachable over quack.",
    endpoints: {
      "POST /quack": "the quack protocol (token is inside the protocol)",
      "GET /token": "admin: the quack address and token for a local DuckDB",
      "POST /query": "admin: { sql, async? } -> { columns, rows }",
      "POST /flush": "admin: checkpoint and persist now",
      "GET /health": "liveness",
    },
    proof: "node examples/proof.mjs <url> <admin-token>",
  });
}

function unauthorized(): Response {
  return json({ error: "unauthorized: send `Authorization: Bearer <ADMIN_TOKEN>`" }, 401);
}

function json(body: unknown, status = 200): Response {
  return new Response(`${JSON.stringify(body, null, 2)}\n`, {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}
