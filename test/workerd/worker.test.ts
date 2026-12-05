/**
 * The deployable surface: the Worker router and the Durable Object behind it.
 *
 * These run against the real `wrangler.test.jsonc`, so the Durable Object is
 * the real one and the module is the real vendored wasm.
 */

import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

// `.dev.vars` can override `vars` in `wrangler.test.jsonc`; take whatever the
// runtime actually gave the worker.
const auth = { authorization: `Bearer ${env.ADMIN_TOKEN}` };

const json = async (response: Response) => (await response.json()) as Record<string, unknown>;

describe("worker", () => {
  it("answers health without a database", async () => {
    const response = await SELF.fetch("https://duck-do.test/health");
    expect(response.status).toBe(200);
    expect(await json(response)).toEqual({ ok: true });
  });

  it("refuses the admin routes without the admin token", async () => {
    expect((await SELF.fetch("https://duck-do.test/token")).status).toBe(401);
    expect(
      (
        await SELF.fetch("https://duck-do.test/query", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ sql: "SELECT 1" }),
        })
      ).status,
    ).toBe(401);
  });

  it("returns a quack address and token", async () => {
    const response = await SELF.fetch("https://duck-do.test/token", { headers: auth });
    expect(response.status).toBe(200);
    const body = await json(response);
    expect(body.address).toBe("quack:duck-do.test:443");
    expect(body.token).toMatch(/^[0-9a-f]{64}$/);
    expect(body.attach).toContain("TYPE quack");
  });

  it("runs SQL through the object", async () => {
    const response = await SELF.fetch("https://duck-do.test/query", {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ sql: "SELECT 42 AS answer" }),
    });
    expect(response.status).toBe(200);
    const body = await json(response);
    expect(body.columns).toEqual(["answer"]);
    expect(body.rows).toEqual([[42]]);
  });

  it("persists a host statement", async () => {
    const insert = await SELF.fetch("https://duck-do.test/query", {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({
        sql: "INSERT INTO proof (id, note) VALUES (100, 'from the route test')",
      }),
    });
    expect(insert.status).toBe(200);

    const flush = await SELF.fetch("https://duck-do.test/flush", { method: "POST", headers: auth });
    expect(await json(flush)).toEqual({ persisted: true });

    const read = await SELF.fetch("https://duck-do.test/query", {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ sql: "SELECT note FROM proof WHERE id = 100" }),
    });
    expect((await json(read)).rows).toEqual([["from the route test"]]);
  });
});
