/**
 * The `CompiledWasm` binding for the vendored module.
 *
 * Wrangler's `CompiledWasm` rule turns `duckdb-base.wasm` into a
 * `WebAssembly.Module`; `bindings.ts` hands it to `instantiateWasm` rather than
 * fetching it.
 */
declare const module: WebAssembly.Module;
export default module;
