# Use JSPI to give synchronous C++ an asynchronous network

DuckDB's `HTTPUtil` is a synchronous C++ interface — `Get` returns a response,
not a future — and duckdb-wasm satisfied it with synchronous `XMLHttpRequest`.
A Cloudflare Worker has neither `XMLHttpRequest` nor anything to block on. We
compile the module with `-s JSPI` and declare the fetch import with the
`__asyncjs__` prefix, so emscripten wraps it with `WebAssembly.Suspending` and
the wasm stack suspends on the promise. From C++ the call is still an ordinary
synchronous call.

## Considered options

- **Asyncify.** Works today, but instruments the whole module: a large size
  penalty and a measurable slowdown on every call. The module already competes
  with a Worker's script limit.
- **Threads.** A Worker has no shared memory, so there is no second stack to
  block.
- **Make the C++ interface asynchronous.** `HTTPUtil` is DuckDB's interface, used
  by httpfs, quack and every extension. Changing it is a fork of the engine, not
  a port.

## Consequences

- A wrapped export **always** returns a promise, even when it never suspends.
  That is why the query entry point is split into `duckdb_web_query_run` (sync,
  cannot reach the network) and `duckdb_web_query_run_async` (may suspend)
  instead of converting every query to async.
- Calling the suspending import from the synchronous export is a hard error at
  the call, before any JavaScript runs. The transport checks a `can_suspend` flag
  and reports an unreachable URL instead of trapping.
- The build now depends on `workerd`'s JSPI support and on emscripten's
  `-sJSPI_EXPORTS` naming the one export. A future emscripten that changes the
  `__asyncjs__` convention would require revisiting both the patch and the
  transport.
