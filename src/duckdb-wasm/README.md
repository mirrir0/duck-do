# DuckDB, built for a Worker

`duckdb-base.wasm` is DuckDB's C API for the web (`lib/` in duckdb-wasm),
compiled by `scripts/duckdb-build.sh` from the sources below. `duckdb-base.js` is
emscripten's glue for it, with upstream's CommonJS/AMD tail replaced by
`export default DuckDB;` so it can be imported as an ES module. Upstream emits a
script that assigns a global and then sets `module.exports`, and the latter
throws under a bundler (`Cannot set property default of [object Module] which
has only a getter`) — the module namespace is not writable.

| | |
|---|---|
| duckdb-wasm | `main` (`8963e7ae68274b5b9c184e8ff54ad47401a1db5c`) — no release ships 2.x, `v1.33.0` is the last tag |
| duckdb | **`v2.0.1`** LTS (Cyanoptera), `8d78114e90a53823803660bf821f6073ac87da8c` |
| nanoarrow | `6c2b508c2bc3d1fa94f5656788265890bb2c9ea2` (upstream, via DuckDB's adapter) |
| emscripten | `6.0.13` |
| mode | `relsize` / `base` — `-Oz`, single-threaded, **wasm_eh**, `FILESYSTEM=0` |
| size | 27.5 MB raw, ~7.7 MB gzipped |
| extensions | `json`, `parquet`, `autocomplete`, `nanoarrow`, `core_functions`, plus `quack` and `relate`; `birdshot` only when `DUCKDB_BIRDSHOT_DIR` is set |
| seed | `seed.data` — a blank database written by **DuckDB 2.0.1**, 12 KB |

`wasm_mvp` was **discontinued in 2.0.1**: core extensions are no longer built for
it. `base` is `wasm_eh`, which workerd supports, and it is the only slim platform
left — `threads` needs shared memory a Worker does not have.

Unlike the 1.4 build, the extensions above are **linked**, not built and left
aside. A Worker cannot load an extension at runtime, so an extension that is not
linked is an extension that does not exist; that is why `read_json` and
`read_parquet` work here and did not in 1.4.

`../../PATCHES.md` explains every patch. In short: `0012` ports `lib/` to DuckDB
2.0.1 (including the `useDirectIO` mapping below), `0013` moves nanoarrow to
upstream `main`, `0014`/`0016` add the JSPI transport and the quack seam,
`0017`–`0019` statically link the extensions. DuckDB **core** needs no patches at
all — the whole emscripten patch set the 1.4 build needed is in
`../../patches/duckdb/obsolete-1.4/`.

`quack` is linked too, and it is the one extension that needed more than a build
flag: its HTTP client is synchronous and a Worker has nothing to block on, so the
transport suspends the wasm stack on `fetch` through JSPI
(`lib/src/host_bridge.js`), and its server, which normally binds a socket, is
driven from the host instead. `../../docs/QUACK.md` has the whole story.

`relate` is linked for the same reason and by the same mechanism, and it is the
remote half of that extension: `cypher()` sends a statement to a graph over HTTP
and decodes what comes back. The store half needs Relate's native C ABI, which a
Worker cannot link, so the wasm build compiles it with `RELATE_REMOTE_ONLY` and
the wire code is the one the native extension uses. Its transport is DuckDB's own
HTTP client, which here is the `fetch` bridge above — so a `duckdb` object can run
Cypher on a `relate` object without either of them copying anything.

`seed.data` exists because DuckDB's wasm build cannot create a file: it has no
emscripten filesystem behind it (`FILESYSTEM=0`), so a database path that does
not exist fails to open rather than being initialised. Every new database starts
from a copy of that blank database.

The file is written by DuckDB **2.0.1**, outside the module, because the module
cannot create one — it has no filesystem to create it on. The recipe is the whole
of it:

```bash
python3 -m venv .venv && .venv/bin/pip install duckdb==2.0.1
.venv/bin/python -c 'import duckdb; c = duckdb.connect("seed.data"); c.execute("CHECKPOINT"); c.close()'
```

The version matters in both directions. A database file carries a storage
version, and DuckDB refuses to open one written by a newer release — so a seed
from 2.1 would be unopenable here, and a seed from 1.4.1 opens but is upgraded
into 2.0.1's format on the first write, which is work done once per database for
no reason. Twelve kilobytes is cheap; carrying a file format the engine no longer
writes is not.

## Why not the npm package

`@duckdb/duckdb-wasm` cannot run here, and the reason is not a version: every
build of it runs the database **behind a Web Worker**. The entry point spawns a
worker, posts it a message and awaits the reply. Under workerd the reply never
comes, so the await hangs — which is why this looked like a wasm instantiation
problem for a long time. The `blocking` builds skip the worker but still fetch
the module relative to `import.meta.url` and branch on `process.platform`,
neither of which exists in a Worker.

Building it ourselves gives us three things the package cannot: no worker, no
fetch (the module arrives as a `WebAssembly.Module` binding and is instantiated
with it), and 3 MB less to download.

## What works

`bindings.ts` drives the module in-thread: `open`, `query` (Arrow IPC out), SQL
errors as messages, and a filesystem shim in which DuckDB reads and writes the
database through the host's own map of buffers. A snapshot is one file — the
database, checkpointed — and it round-trips, repeatedly.

Measured in workerd (20 000 rows, `id BIGINT` + `name VARCHAR`):

| | |
|---|---|
| instantiate the module | 6 ms |
| open a database | 118 ms |
| insert 20 000 rows | 52 ms |
| full scan | 8 ms |
| checkpoint + snapshot | 26 ms for 885 KB |
| restore (new module, open, count) | 64 ms |

## The one thing that made durability work

`useDirectIO: true` when opening. Without it, a checkpoint writes its data
blocks and then **loses the header block**: the write lands in a page-buffer
frame that `duckdb_web_flush_files` never writes back, so the file on disk still
describes the database as it was when it was opened. Everything *looked* right —
`CHECKPOINT` returned success, the data blocks were written, the write-ahead log
was marked and closed — and a restored snapshot came back empty.

With direct IO the buffered filesystem bypasses the page buffer, so every write
reaches this host as it happens and the header block arrives at offset 4096
during the checkpoint. It is also the mode that matches how the host works: the
buffer map is the storage, and a second cache in between can only disagree with
it.

The cost is the page cache and readahead DuckDB would otherwise keep in wasm.
The numbers above say it is not a problem at this scale; it is worth measuring
again against a few hundred megabytes, where page-cache reuse matters more.

## Remote files (httpfs, adapted)

`LOAD httpfs` is not available here and the extension cannot be ported cheaply:
out-of-tree httpfs needs OpenSSL (`src/crypto.cpp` is AES-GCM and RNG for S3
secrets), and its HTTP client is emscripten glue around **synchronous
`XMLHttpRequest`** — which workerd does not have, and which a Durable Object
cannot emulate because its `fetch` is asynchronous.

What that extension provides is a *filesystem for remote paths*, and this host
already has one. The 1.4 build needed two patches for it; in the 2.0.1 build the
transport is inverted instead, because it has to be: the **host** fetches and
DuckDB reads bytes.

```ts
await db.attachRemote("s3://bucket/data.parquet", { credentials, region });
db.queryRemote("SELECT count(*) FROM read_parquet('s3://bucket/data.parquet')");
```

Three pieces make that work.

**Signing is host-side.** `sigv4.ts` implements AWS Signature Version 4 with
`crypto.subtle` — the platform already has a hash and four HMACs, so no OpenSSL
is compiled into wasm. It reproduces AWS's published `GET Object` example
signature exactly, which is what the unit test asserts.

**Secrets never enter the database.** Credentials are passed to `attachRemote`,
used to sign each request, and never appear in SQL or in the module. A session
token becomes `x-amz-security-token` and is signed with the rest.

**Ranges are paged, with a retry.** DuckDB's reads are synchronous, so a chunk
the host does not have cannot be waited for: the read records the miss and fails
the statement. `queryRemote` runs the statement, fetches what it asked for, and
runs it again — until it stops asking. Two details make that converge:

- fetched bytes are stored *per chunk*, with one chunk of readahead, so a
  sequential scan stops asking after the first range;
- the file is **dropped** from DuckDB before each retry. A failed read leaves
  pages in the page buffer that claim to be loaded, so without the drop the retry
  reads poisoned pages and reports "no magic bytes at end of file" instead of a
  miss. That one cost an afternoon.

Measured: a 15 KB CSV over HTTPS lands in 2 passes, an 8 KB parquet in 3 with
2 KiB chunks. Re-executing a statement is the price of a synchronous filesystem
behind an asynchronous transport; chunk size is the dial.

Supported: `http://`, `https://`, `s3://` and the `s3a/s3n/gcs/gs/r2` aliases,
virtual-hosted or path-style (`endpoint`), signed or unsigned. Not supported:
writes to remote objects, and query-string pre-signing.

## Debugging notes

Three things cost most of the time here, in case they come up again:

- **`EMSCRIPTEN` vs `__EMSCRIPTEN__`.** Emscripten 6 dropped the bare macro.
  `lib/include/duckdb/web/environment.h` picks `Environment::WEB` vs `NATIVE`
  with it, so the module compiled as a *native* build and reached for a
  filesystem that does not exist — which surfaces as `Function not implemented`
  from `local_file_system.cpp`, i.e. as a missing syscall rather than a missing
  macro. (This was a 1.4 problem; the 2.0.1 `lib/` uses `__EMSCRIPTEN__`.)
- **`duckdb_web_connect` returns its handle directly**, not through the response
  struct. Reading the struct for it gets whatever the previous call left on the
  stack: in Node a plausible pointer that happens to work, in workerd a parser
  error from a connection that is not a connection.
- **The existence probe must answer "no such file".** `WebFileSystem` caches the
  first handle it is given for a path, so answering the read-only probe pins a
  read-only handle for the file DuckDB is about to write.

## Patches

See `../../PATCHES.md`. The live set is `patches/duckdb/0012`–`0020` plus
`patches/quack/0002`; the 1.4 set under `patches/duckdb/obsolete-1.4/` is the
record and is not applied.

## Licence

DuckDB is MIT licensed. This directory is a build of it, not a modification of
its source; the patches live in `patches/` and are applied to a checkout, never
to the vendored artifact.
