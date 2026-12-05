# The patches

`../PATCHES.md` explains each patch in full: what breaks under `workerd`, what
the patch changes, and what it costs. This file is only the map.

## `duckdb/`

Applied by `scripts/duckdb-build.sh` to a `duckdb-wasm` checkout at
`8963e7ae68274b5b9c184e8ff54ad47401a1db5c`, in numeric order.

| patch | target | what it does |
|---|---|---|
| `0012-duckdb-2.0-lib-port.patch` | `lib/` | port `lib/` to DuckDB 2.0.1; build-local export list; JSPI link flags; `useDirectIO` → `io_mode DIRECT_IO` |
| `0013-nanoarrow-current-upstream.patch` | `submodules/duckdb-nanoarrow` | move the `FetchContent` pin to upstream nanoarrow `main` `6c2b508` |
| `0014-quack-server-seam.patch` | `lib/` | `duckdb_web_query_run_async`; static-link quack; the `duckdb_web_quack_*` C ABI |
| `0015-wasm-build-quack-optin.patch` | `scripts/wasm_build_lib.sh` | quack no longer requires vcpkg (OpenSSL was server-only) |
| `0016-jspi-http-transport.patch` | `lib/` | JSPI `fetch` transport in `host_bridge.js`; host CSPRNG; one `HostFetch` for all verbs |
| `0017-wasm-extension-config.patch` | `extension_config_wasm.cmake` | trim and **link** the extension set; opt-in quack and relate |
| `0018-wasm-relate-extension.patch` | `lib/` | statically link and register the relate extension |
| `0019-wasm-birdshot-extension.patch` | `lib/` | statically link and register the birdshot extension (optional; `DUCKDB_BIRDSHOT_DIR`) |
| `0020-quack-async-suspend.patch` | `lib/` | make the quack handler a JSPI export, so a quack statement can itself reach the network (`cypher()`) |

`0013` is applied to the nanoarrow submodule, not the parent; the script handles
it explicitly.

## `duckdb/obsolete-1.4/`

Not applied. The DuckDB **1.4** patch set, kept because it shows why 2.0.1 needs
no changes to DuckDB core. See `../PATCHES.md` §4.

## `quack/`

| patch | applied where | what it does |
|---|---|---|
| `0001-extension-config.patch` | `duckdb-wasm` | the original standalone quack entry in the wasm extension config; now folded into `duckdb/0017` and not applied by the script |
| `0002-client-only-and-server-seam.patch` | `duckdb-quack` | drop the listener, expose `HandleMessage`, add `quack_web.cpp`, run statements inline, take random bytes from the host |

Apply `0002` to the quack checkout **before** building:

```sh
git -C ~/src/duckdb-quack apply patches/quack/0002-client-only-and-server-seam.patch
```
