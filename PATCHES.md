# The patches

This document explains every change this repository makes to DuckDB, to
`duckdb-wasm`, and to the `duckdb-quack` extension, so that the result can run
inside a Cloudflare Durable Object.

The patches are not a port in the usual sense. DuckDB compiles for wasm without
complaint; what fails is everything around it — the module's *entry point*, its
*transport*, its *extensions*, its *entropy*, and its *threads*. Each patch is
one of those collisions, and the order below is the order the build applies them.

> The vendored `src/duckdb-wasm/duckdb-base.wasm` was built from a checkout with
> these patches applied. `scripts/duckdb-build.sh` reproduces it. The patches are
> never applied to the vendored artifact.

## 0. What a Durable Object actually forbids

| the platform | what DuckDB assumes | what it costs |
|---|---|---|
| no threads, no shared memory | `std::thread`, a task scheduler sized by CPU count | the `base`/`wasm_eh` platform, single-threaded; quack runs statements inline |
| no synchronous HTTP, no `XMLHttpRequest` | `HTTPUtil::Get` returns a response, not a future | a JSPI-suspended `fetch` import |
| no filesystem (`FILESYSTEM=0`) | `open()` creates or reads a file | the host holds the database as buffers; a blank `seed.data` supplies the first one |
| no dynamic extension loading | `LOAD`/`INSTALL` dlopen a side module | every extension is statically linked and registered by hand |
| no sockets | quack's server binds a port | `HandleMessage` is exposed as a byte-in/byte-out seam |
| no entropy source | mbedtls generates keys from `/dev/urandom` | the host's `crypto.getRandomValues` supplies random bytes |
| a finite script size | the full extension set | `-Oz`/`relsize`, and `icu`, `tpcds`, `tpch` are dropped |

The npm package `@duckdb/duckdb-wasm` cannot be used even before these: every
build of it runs the database behind a Web Worker, so its entry point spawns a
worker, posts it a message, and awaits a reply. Under `workerd` the reply never
arrives and the await hangs — a hang, not an error. The `blocking` builds skip
the worker but still fetch the module relative to `import.meta.url` and branch
on `process.platform`. Building the module ourselves is the only way to
instantiate a `WebAssembly.Module` binding directly and keep everything on the
calling thread.

## 1. How the build is assembled

```
duckdb-wasm @ 8963e7a
├── lib/                      ← duckdb-wasm's C API for the web (duckdb_web_*)
│   ├── patches 0012, 0014, 0015, 0016
│   └── submodules/duckdb     ← DuckDB v2.0.1 (patched only through duckdb-wasm)
├── submodules/duckdb-nanoarrow  ← patch 0013
├── extension_config_wasm.cmake  ← patches 0017, 0018, 0019
└── scripts/wasm_build_lib.sh    ← patch 0015

duckdb-quack @ 3bc63c0
└── patches/quack/0002        ← applied by hand before the build
```

The build script applies `patches/duckdb/00*.patch` to the `duckdb-wasm`
checkout. `0013` is the one exception: it targets `submodules/duckdb-nanoarrow`,
so the loop's attempt on the parent fails harmlessly and the script applies it
to the submodule explicitly.

DuckDB **core** needs no patches for 2.0.1. The whole emscripten patch set the
1.4 build needed is preserved under `patches/duckdb/obsolete-1.4/` and is not
applied. That is the single biggest difference between the two builds.

## 2. The DuckDB patches

### `0012-duckdb-2.0-lib-port.patch`

**Files:** `lib/CMakeLists.txt`, `lib/include/duckdb/web/extension_provider.h`,
`lib/src/extension_provider.cc`, `lib/src/webdb.cc`.

This is the port of duckdb-wasm's `lib/` from DuckDB 1.4 to 2.0.1, plus the link
scaffolding the other patches need. It does four things.

**1. The exported-functions list becomes build-local.** Upstream hard-codes
`../../../lib/base_exported_list.txt` in three places. The patch copies that list
to `${CMAKE_BINARY_DIR}/exported_list.txt` and appends the five
`_duckdb_web_quack_*` exports when `DUCKDB_QUACK_DIR` is set. The quack seam only
exists in a build that links quack; putting its exports in the base list would
make every other build fail on undefined symbols.

**2. JSPI link flags.** On the `FILESYSTEM=0` branch (the one this build uses) it
adds:

```
-s JSPI -s JSPI_EXPORTS=duckdb_web_query_run_async
--js-library ${CMAKE_SOURCE_DIR}/src/host_bridge.js
```

Only the exports named here are wrapped with `WebAssembly.promising`. `0012`
names `duckdb_web_query_run_async`; `0020` adds `duckdb_web_quack_handle`.
Everything else keeps its ordinary synchronous signature. `host_bridge.js` is the
new JS library added by `0016`.

**3. Quack is registered by hand.** `-DDUCKDB_QUACK_EXTENSION` is added to the
compile flags. DuckDB's generated static loader only knows the extensions named
in `STATICALLY_LINK_EXTENSIONS`, and that list is `core_functions`; an extension
compiled but not named there is never called.

**4. Two real 2.0 API changes.**

- `WasmExtensionProvider::UsesExtensionDirectory` is deleted. DuckDB 2.0 removed
  the virtual.
- `TryInitialLoad` stops being an `override`: 2.0 moved first-load out of
  `ExternalExtensionProvider` and into the installer. The method is kept because
  the provider still owns the decision.
- In `webdb.cc`, `useDirectIO` is mapped onto
  `db_config.options.main_database_options["io_mode"] = Value("DIRECT_IO")`.
  2.0 moved `use_direct_io` from a database-wide option to an ATTACH option, and
  duckdb-wasm's own comment said the flag was ignored. Without this the page
  buffer keeps the **header block**: a checkpoint writes its data blocks and
  loses the header, so a restored snapshot opens as an empty database. It is the
  difference between a snapshot and a pile of blocks.

The exported-functions and JSPI changes are scaffolding for `0014` and `0016`;
the API changes are what 2.0.1 actually requires.

### `0013-nanoarrow-current-upstream.patch`

**File:** `submodules/duckdb-nanoarrow/CMakeLists.txt`.

The `duckdb-nanoarrow` adapter is a CMake shim around Apache Arrow's
`nanoarrow`, not a fork of it. Upstream pins commit `6657945`, waiting for IPC
body compression (apache/arrow-nanoarrow#935) to reach a release. The `0.9.0`
*release* still predates it, and this adapter's own codecs call
`ArrowIpcEncoderSetCompression` and friends, which `0.9.0` does not have — so a
tag is not an option.

The patch moves the `FetchContent` URL to upstream `main` at
`6c2b508c2bc3d1fa94f5656788265890bb2c9ea2` and updates the SHA-256. Tracking a
commit, not a branch, keeps the build reproducible; `shasum -a 256` the new
tarball and bump both lines to move it.

### `0014-quack-server-seam.patch`

**Files:** `lib/base_exported_list.txt`, `lib/cmake/duckdb.cmake`,
`lib/src/webdb_api.cc`.

Three seams, all needed for quack and for the asynchronous transport.

**1. The async query export.** `_duckdb_web_query_run_async` is appended to the
exported list, and `webdb_api.cc` defines it:

```cpp
void duckdb_web_query_run_async(WASMResponse* packed, ConnectionHdl connHdl, const char* script) {
    web::ScopedSuspend allow;
    duckdb_web_query_run(packed, connHdl, script);
}
```

`ScopedSuspend` raises `web::can_suspend`, which the transport reads. This is the
only export wrapped with `WebAssembly.promising`, and it exists because a wrapped
export *always* returns a promise — even when it never suspends. The split lets
ordinary statements stay synchronous.

**2. Quack joins the static link.** `DUCKDB_STATICALLY_LINKED` becomes
`core_functions;quack` when `DUCKDB_QUACK_DIR` is set, and
`STATICALLY_LINK_EXTENSIONS` receives the packed list. The archive is also added
to `target_link_libraries`. An archive is only in the link because something
names it, and the `duckdb_extension_quack_describe` function that registers the
extension lives in that archive. Missing it is not a link error — the entry point
is referenced through a stub that aborts.

**3. The quack C ABI.** `webdb_api.cc` declares and exports:

```
duckdb_web_quack_server_create   duckdb_web_quack_handle
duckdb_web_quack_free            duckdb_web_quack_server_destroy
duckdb_web_quack_last_error
```

They forward to `quack_web_*` in the extension. The bytes are opaque here: this
build carries them, the protocol lives in quack. `server_create` takes the
database instance out of the connection's context; `handle` takes request bytes
and a peer string and returns malloc'd response bytes the caller must free.

### `0015-wasm-build-quack-optin.patch`

**File:** `scripts/wasm_build_lib.sh`.

Upstream requires vcpkg whenever either AWS or quack is being built, because both
used OpenSSL. Quack is client-only here and its OpenSSL dependency belonged to
the server's TLS listener, so the patch removes `DUCKDB_QUACK_DIRECTORY` from the
vcpkg condition and leaves AWS. Without it, a wasm build of quack demands a
vcpkg toolchain it no longer needs.

### `0016-jspi-http-transport.patch`

**Files:** `lib/include/duckdb/web/http_wasm.h`, new `lib/src/host_bridge.js`,
`lib/src/http_wasm.cc`.

This is the largest patch, and the one that makes network access possible at all.

DuckDB's `HTTPUtil` is a **synchronous** C++ interface: `Get` returns an
`HTTPResponse`, not a future. duckdb-wasm satisfied it with synchronous
`XMLHttpRequest`, which a Worker does not have and cannot emulate. JSPI closes
the gap: an import named `__asyncjs__*` is wrapped by emscripten with
`WebAssembly.Suspending`, so a JS function that returns a promise suspends the
wasm stack and resumes it when the promise settles. From C++ the call is still an
ordinary synchronous call.

The patch has three parts.

**1. `can_suspend`.** `http_wasm.h` adds `web::can_suspend` and `ScopedSuspend`.
Only an export wrapped with `WebAssembly.promising` may suspend; from any other
export, suspending is a hard error *at the call*, before any JavaScript runs. The
async entry points raise the flag for the duration of the call, and the transport
reads it to choose between suspending on `fetch` and reporting the URL as
unreachable. This is why the failure is a message rather than a trap.

**2. `host_bridge.js`.** A new emscripten JS library with two imports:

- `__asyncjs__duckdb_web_http_fetch(method, url, headerCount, headers, body,
  bodyLength, maySuspend)`. Deliberately **not** an `async function`: it must
  return the number `0`, not a promise, when the caller may not suspend. When it
  may, it returns an async IIFE that calls `fetch`, copies the status, headers and
  body into the wasm heap, and returns a pointer to a two-word descriptor:
  `[pointer to header block, body length]`, with the body following at `+8`. The
  header block is `[status, header length]`, with `"name: value\r\n"` lines at
  `+8`. Both allocations happen before any `Uint8Array` view is taken, because
  `_malloc` can grow the heap and invalidate a cached view.
- `duckdb_web_random_hex(outAt, byteCount)`. Synchronous, backed by
  `crypto.getRandomValues`, hex-encoded two characters per byte. It exists
  because wasm has no entropy source and mbedtls refuses to invent one. Quack
  uses it for its HMAC key and its connection ids.

**3. One `HostFetch` for all five verbs.** The five `EM_ASM` blocks in
`http_wasm.cc` — `Get`, `Head`, `Post`, `Put`, `Delete` — each carried its own
copy of the request/response layout and had drifted apart. The patch replaces all
of them with `ResolveUrl` (relative-to-host, S3-tables proxy, default scheme) and
`HostFetch`, which:

- refuses when `!web::can_suspend`, returning a 404 whose reason names the
  synchronous entry point;
- flattens the headers into an array of `const char*` pairs;
- calls the suspending import;
- parses the descriptor, status, headers and body into one `HTTPResponse`;
- frees both blocks.

`Get` then feeds `info.content_handler`; `Post` appends a 2xx body to
`info.buffer_out`. `Head` and `Delete` carry no content handler upstream, so their
body is returned and nothing streams it. `Options` still throws.

The same patch registers the client under the name `httplib`, which is the name
httpfs and quack resolve through `HTTPUtil`. No extension supplies its own
transport.

### `0017-wasm-extension-config.patch`

**File:** `extension_config_wasm.cmake`.

Upstream's wasm config links `json`, `parquet`, `autocomplete`, `icu`, `tpcds`
and `tpch`, and builds nanoarrow. The patch:

- drops `icu`, `tpcds` and `tpch`. Each is more wasm in a module that competes
  with a Worker's script limit, and none answers a question this host asks.
- keeps `json`, `parquet`, `autocomplete` and `nanoarrow`.
- **links** them instead of building them aside. A Worker cannot load an
  extension at runtime, so an extension that is not linked is an extension that
  does not exist. That is why `read_json` and `read_parquet` work here and did
  not in the 1.4 build.
- adds `quack` when `DUCKDB_QUACK_DIR` is set, and `relate` when
  `DUCKDB_RELATE_DIR` is set.

The environment variables are read with `$ENV{...}` because this file is read by
the DuckDB sub-build, which does not inherit the outer project's CMake cache.

### `0018-wasm-relate-extension.patch`

**Files:** `lib/cmake/duckdb.cmake`, `lib/CMakeLists.txt`, `lib/src/webdb.cc`.

The same static-link rule as quack, applied to the `relate` extension:

- `relate` joins `DUCKDB_STATICALLY_LINKED` and `librelate_extension.a` joins
  the link, guarded by `DUCKDB_RELATE_DIR`;
- `-DDUCKDB_RELATE_EXTENSION` is added;
- `duckdb_extension_relate_describe` is declared and registered in the static
  extension initialiser.

`cypher()` is a table function. A table function that is never registered is a
function that does not exist. The extension is compiled remote-only: its store
half needs Relate's native C ABI, which a Worker cannot link, so the build uses
the same wire code and schema the native extension uses.

### `0019-wasm-birdshot-extension.patch` (optional)

**Files:** `extension_config_wasm.cmake`, `lib/CMakeLists.txt`,
`lib/cmake/duckdb.cmake`, `lib/src/webdb.cc`.

Birdshot is the enforcement path: auth/authz hooks, the grant store, and the audit
ring. It is **opt-in** and not part of the demo: a module without it does not
enforce anything, which is the right answer for a database that is not governed
by a policy engine. Set `DUCKDB_BIRDSHOT_DIR` to link it. It follows exactly the `0018` pattern — config entry, static-link list,
archive, compile define, describe registration — and for the same reason: an entry
point nobody calls registers nothing, and a module that loads and answers queries
while enforcing nothing is worse than one that refuses to start.

OpenSSL is not part of this build, because a Worker has none. Birdshot's JWT
verifiers compile out and refuse; the host authenticates the caller and asserts
the session with `birdshot_assert_session`, which is the same binding a verified
token produces. That is sound here and only here: a Durable Object has no engine
socket for an agent to present a token on.

`0017`, `0018` and `0019` are cumulative and optional in the same way: each block
is guarded by its own environment variable, so a build with only quack produces a
module with only quack.

### `0020-quack-async-suspend.patch`

**Files:** `lib/CMakeLists.txt`, `lib/src/webdb_api.cc`.

A quack statement can itself reach the network: a remote DuckDB running
`cypher(url, …)` posts to a Relate graph while it answers the quack request.
The transport may only suspend from an export wrapped with
`WebAssembly.promising`, and `duckdb_web_quack_handle` was not.

The patch adds `duckdb_web_quack_handle` to `JSPI_EXPORTS` and raises
`web::ScopedSuspend` for the duration of the handler. The export now always
returns a promise, so the host awaits it: `DuckDB.quackHandleAsync` and
`DuckDBStore.quackHandleAsync`. There is no synchronous quack handle any more —
calling one would read a promise as a pointer.

## 3. The quack extension patches

Quack is DuckDB's own client/server protocol, implemented as a **storage
extension**: a catalog with a transaction manager and a physical insert behind
it. That is what makes `INSERT INTO remote.t` a synchronous write that travels to
the owner while the statement runs. `docs/QUACK.md` is the long form.

### `0001-extension-config.patch`

**File:** `duckdb-wasm/extension_config_wasm.cmake`.

The original standalone change that adds quack to the static extension config,
guarded by `DUCKDB_QUACK_DIR`. It is kept as the record of the quack-only change.
The build script no longer applies it, because `0017` contains the same change
plus the relate and birdshot entries; applying both would conflict.

### `0002-client-only-and-server-seam.patch`

**Files:** `CMakeLists.txt`, `src/CMakeLists.txt`, `src/include/quack_client.hpp`,
`src/include/quack_server.hpp`, `src/quack_client.cpp`, `src/quack_extension.cpp`,
`src/quack_random.cpp`, `src/quack_server.cpp`, `src/quack_storage.cpp`, new
`src/quack_web.cpp`.

It started as "client only" and is still shaped like a subtraction:

**The listener goes.** `quack_http_server.cpp`, `quack_ssl_key_generator.cpp`,
`quack_start_stop.cpp`, `quack_active_connections.cpp` and `quack_clear_cache.cpp`
leave the source list, and the `quack_serve`, `quack_stop`, `quack_server_list`,
`quack_generate_keys`, `quack_clear_cache` and `quack_active_connections`
functions are no longer registered. OpenSSL is removed from `CMakeLists.txt` and
the TLS client (`PinnedHttpsQuackClient`) is compiled out under `DUCKDB_WASM`.
The remaining client resolves `HTTPUtil` to the module's `httplib` client and does
not autoload httpfs.

**`HandleMessage` becomes public.** It is the whole protocol, and a host that
already owns HTTP wants to call it with bytes rather than a socket.

**`quack_web.cpp` is added.** The seam:

```
quack_web_server_create(instance, token) -> handle
quack_web_handle(handle, request, len, peer, &response_len) -> malloc'd bytes
quack_web_free(bytes)
quack_web_server_destroy(handle)
quack_web_last_error()
```

A server is created without a listener, for `quack:localhost:0`, and owned
together with the `Connection` whose context it runs in. A C ABI boundary has no
exception channel, so creation returns null and records the reason in
`web_quack_last_error`.

**Statements run inline.** `QuackServer` normally drives each statement on a
worker thread and streams batches from a byte-bounded buffer so the handler can
answer before the query finishes. A Worker has no threads. The statement now runs
inline, after the statement lock is released, against an **unbounded** buffer
(`QuackResultStream(0)`), so it completes instead of blocking on a consumer that
cannot exist. Streaming still works: the batches are already there when `FETCH`
asks for them. Cache teardown and storage teardown stop detaching a thread and
free in place.

**Random bytes come from the host.** `QuackRandomToken` calls
`duckdb_web_random_hex` under `DUCKDB_WASM` before falling back to DuckDB's
encryption util. The server constructor accepts an `hmac_key` so the host can
supply one; empty means "derive it the old way". The key and the connection ids
both come from the platform CSPRNG, which is why the first round trip used to
reach the server and then fail *inside* it.

Two things it does not fix, and they are DuckDB's rather than quack's: there is no
cross-database two-phase commit, and a very large result is buffered whole.

## 4. The obsolete 1.4 set

`patches/duckdb/obsolete-1.4/` is not applied. It is the record of what DuckDB
**1.4.3** needed, kept because it explains why the 2.0.1 build is so much
smaller. The numbering has a gap (`0008` was folded into `0009`).

| patch | what it did | why 2.0.1 does not need it |
|---|---|---|
| `0001-trim-wasm-extensions` | dropped `parquet`, `icu`, `tpcds`, `tpch`; kept `json`, `autocomplete` | `0017` keeps `parquet` and links it; the others are still dropped |
| `0002-thrift-enum-iterator-equality` | added `TEnumIterator::operator==`; libc++ 21 stopped inferring it from `!=` | 2.0.1's thrift is newer, or parquet is linked differently |
| `0003-emscripten-macro` | replaced `#ifdef EMSCRIPTEN` with `__EMSCRIPTEN__` throughout `lib/` | duckdb-wasm's `lib/` was updated |
| `0004-drop-createDyncallWrapper` | removed `createDyncallWrapper` from `EXPORTED_RUNTIME_METHODS`, exported `HEAPU8` | upstream glue changed |
| `0005-sched-getcpu-stub` | added a JS `sched_getcpu: () => 0` stub | the symbol is no longer referenced, or comes from elsewhere |
| `0006-duckdb-emscripten-macro` | the same macro fix inside DuckDB's `task_scheduler.cpp` | DuckDB core was updated |
| `0007-httpfs-emscripten-deps` | stopped `find_package(OpenSSL/CURL REQUIRED)` under wasm; used mbedtls | httpfs is not part of this build |
| `0009-web-fs-handles-remote-paths` | asked the default filesystem before `VirtualFileSystem` demanded an extension | the remote path is now served by the host differently |
| `0010-web-fs-can-handle-remote` | `WebFileSystem::CanHandleFile` answers yes for `http(s)://`, `s3://`, …; `BufferedFileSystem` forwards it | folded into the same area; not needed for the 2.0.1 build |
| `0011-link-parquet` | added `parquet` to `DUCKDB_EXTENSIONS` | `0017` links it through the wasm extension config |

The important fact is the shape: **1.4 needed patches inside DuckDB core**
(`task_scheduler.cpp`, `virtual_file_system.cpp`, `third_party/thrift`), while
**2.0.1 needs none**. Everything in the live set is in `duckdb-wasm`'s `lib/`,
its CMake config, or the extension source.

## 5. What the build script does that is not a patch

`scripts/duckdb-build.sh` is part of the packaging, and three of its steps are
load-bearing:

**The ESM tail.** Upstream's emscripten glue ends with a CommonJS/AMD assignment
that sets `module.exports`. Under a bundler the module namespace is not writable,
so this throws `Cannot set property default of [object Module] which has only a
getter`. The script replaces the tail with `export default DuckDB;`.

**`ENVIRONMENT_IS_NODE = false`.** Emscripten sniffs Node through
`globalThis.process.versions.node`. A deployed Worker has that when the bundler
enables `nodejs_compat` (which it does here, because the glue contains a dead
`require("node:fs")`), and the Node branch then reads `__dirname`, which does not
exist. The module is only ever instantiated in a Worker, so the script says so
instead of guessing. This is also why the README's `wrangler.jsonc` does not need
to define `process.versions.node` away.

**The stub check.** Before syncing, the script greps the glue for the
`duckdb_extension_*_describe` of every extension it asked for — quack and relate,
and birdshot only when `DUCKDB_BIRDSHOT_DIR` is set. If one is present, the
extension is an emscripten abort stub — compiled, referenced, but not linked.
The build is green and the engine traps at open with `missing function: …`. When
birdshot is opted in, the script also refuses to sync a module without
`birdshot_assert_session`; when it is not, the module is built without it.

**Provenance.** The script prints the exact duckdb-wasm commit, DuckDB version,
nanoarrow commit and build mode, so the values in this repository's README can be
checked rather than trusted.

## 6. The vendored module

`src/duckdb-wasm/` is the packaging on the host side:

- `duckdb-base.wasm` — the module, 27.5 MB raw.
- `duckdb-base.js` — emscripten's glue, with the ESM tail and the Node branch
  rewritten as above.
- `duckdb-base.d.ts` — the slice of the module object the bindings call.
- `bindings.ts` — `DuckDB.create()` instantiates the `CompiledWasm` binding with
  `instantiateWasm`, opens a database against a host-held buffer, runs SQL
  through `duckdb_web_*`, returns Arrow IPC, snapshots by copying the image out,
  and drives the quack seam. It is the "no worker, no fetch" half of the story.
- `sigv4.ts` — AWS Signature V4 with `crypto.subtle`, so remote S3 reads need no
  OpenSSL in wasm.
- `seed.data` — a blank database written by DuckDB 2.0.1 outside the module.
  `FILESYSTEM=0` means the module cannot create a file, so every new database
  starts from a copy of this one. A file carries a storage version, and DuckDB
  refuses one written by a newer release; a 1.4 seed would be upgraded on first
  write for no reason.

The `useDirectIO` mapping in `0012` is what makes the snapshot half work: without
it a checkpoint writes the data blocks and loses the header block.

## 7. Reproducing

```sh
# 1. the extension source, patched by hand
git clone https://github.com/duckdb/duckdb-quack ~/src/duckdb-quack
git -C ~/src/duckdb-quack checkout 3bc63c01f80a13d57ca02a721dd13908c1d934c1
git -C ~/src/duckdb-quack apply patches/quack/0002-client-only-and-server-seam.patch

# 2. the module: clone, patch, build, verify, sync
bash scripts/duckdb-build.sh --sync
```

The script clones `duckdb-wasm` at the pinned commit if `~/src/duckdb-wasm` does
not exist, initialises only the missing submodules (an unconditional
`git submodule update` refuses to check out over an already-patched tree, which
turns the second build into a failure), applies `patches/duckdb/00*.patch`, and
builds with `OVERRIDE_GIT_DESCRIBE=v2.0.1` so `SELECT version()` answers the
release rather than a bare commit hash.

`DUCKDB_QUACK_DIR` is required. `DUCKDB_RELATE_DIR` and `DUCKDB_BIRDSHOT_DIR`
are optional and only affect whether `0018`/`0019` do anything.
