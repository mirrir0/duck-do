/**
 * The test environment's worker entry.
 *
 * The tests import `src/duckdb-wasm/bindings.ts` directly, so this never serves
 * a request. It exists because the Cloudflare vitest plugin wants a `main` and a
 * place to hang the `CompiledWasm` / `Data` rules on.
 */
export default {
  fetch(): Response {
    return new Response("duckdb-durable-object test worker\n", { status: 200 });
  },
};
