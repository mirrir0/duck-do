# DuckDB on a Durable Object

DuckDB's web build, patched and packaged so a Cloudflare Durable Object can
instantiate it **in-thread** and run SQL against it: no Web Worker, no `fetch`
of the module, no dynamic extension loading, no filesystem, no threads.

This repository is only that work. It is the patch set, the build script, the
vendored module, and the TypeScript bindings that drive it. It is extracted from
[`durelate`](https://github.com/mirrir0/durelate), where the module runs inside a
graph database; the host-specific engine and routing code is deliberately not
here.

> **Read [`PATCHES.md`](./PATCHES.md) first.** It explains every patch: what
> breaks under `workerd`, what the patch changes, and what it costs.

## What is here

| path | what it is |
|---|---|
| `patches/duckdb/` | patches applied to a `duckdb-wasm` checkout (and its `duckdb` submodule) |
| `patches/duckdb/obsolete-1.4/` | the patch set DuckDB **1.4** needed; kept as the record, not applied |
| `patches/quack/` | patches applied to the `duckdb-quack` extension source |
| `scripts/duckdb-build.sh` | clones, patches, builds, verifies and syncs the module |
| `src/duckdb-wasm/` | the built `.wasm` + emscripten glue, the TypeScript bindings, and `seed.data` |
| `docs/QUACK.md` | the long form of the quack port: listener, threads, transport |
| `test/` | the in-`workerd` tests that exercise the module and the JSPI transport |

## Provenance

| | |
|---|---|
| duckdb-wasm | `main` @ `8963e7ae68274b5b9c184e8ff54ad47401a1db5c` (no release ships DuckDB 2.x) |
| duckdb | **v2.0.1** LTS (Cyanoptera), `8d78114e90a53823803660bf821f6073ac87da8c` |
| nanoarrow | `6c2b508c2bc3d1fa94f5656788265890bb2c9ea2` (upstream, via DuckDB's adapter) |
| emscripten | `6.0.13` |
| mode | `relsize` / `base` — `-Oz`, single-threaded, **wasm_eh**, `FILESYSTEM=0` |
| size | 27.5 MB raw, ~7.7 MB gzipped |
| extensions | `json`, `parquet`, `autocomplete`, `nanoarrow`, `core_functions`, plus `quack`, `relate`, `birdshot` when their sources are present |

`wasm_mvp` was discontinued in DuckDB 2.0.1. `base` is `wasm_eh`, which `workerd`
supports; `threads` needs shared memory a Worker does not have.

## Building

Requirements: `emcc` on `PATH` (built with 6.0.13), `cmake`, `ninja`, `ccache`,
and Python 3.

The build needs the extension sources it links:

```sh
git clone https://github.com/duckdb/duckdb-quack ~/src/duckdb-quack
git -C ~/src/duckdb-quack checkout 3bc63c01f80a13d57ca02a721dd13908c1d934c1
git -C ~/src/duckdb-quack apply patches/quack/0002-client-only-and-server-seam.patch
```

`DUCKDB_RELATE_DIR` and `DUCKDB_BIRDSHOT_DIR` are optional; when they are not
set, the corresponding patches do nothing and the module is built without them.
`DUCKDB_QUACK_DIR` is required by the script, because a module without quack is a
module that cannot attach a peer.

```sh
bash scripts/duckdb-build.sh            # build into ~/src/duckdb-wasm
bash scripts/duckdb-build.sh --sync     # …and copy the artifacts into src/duckdb-wasm/
```

The script refuses to sync a module in which quack, relate or birdshot is an
emscripten abort stub, and refuses to sync a module with no `birdshot` in it. An
extension that is loaded but not linked registers a symbol nobody defines; the
build stays green and the engine traps at open with `missing function: …`.

## The short version of why

| constraint | consequence |
|---|---|
| every npm `@duckdb/duckdb-wasm` build runs the database behind a Web Worker | the entry point awaits a reply that never arrives under `workerd` — a hang, not an error. Build the module ourselves and drive the C API in-thread. |
| a Worker has no synchronous HTTP and no `XMLHttpRequest` | DuckDB's `HTTPUtil` is a synchronous C++ interface. Patch the transport to call a `fetch` import through **JSPI**, which suspends the wasm stack. |
| a Worker cannot load an extension at runtime | every extension must be **statically linked** and registered by hand. |
| a Worker has no filesystem (`FILESYSTEM=0`) | the host holds the database image as buffers; `seed.data` is a blank database because the module cannot create a file. |
| a Worker has no threads | quack's server runs statements inline against an unbounded buffer. |
| a Worker has no entropy source | quack's HMAC key and connection ids come from `crypto.getRandomValues` through the host. |
| a Worker's script size is finite | `relsize`/`-Oz`, and `icu`, `tpcds`, `tpch` are dropped. |

## License

DuckDB is MIT licensed. This repository is a build of it plus the patches that
make the build usable on a Durable Object; the patches live in `patches/` and
are applied to a checkout, never to the vendored artifact. See `LICENSE`.
