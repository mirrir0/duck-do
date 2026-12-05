# AGENTS.md

Onboarding for an agent (or a human) who has just opened this repository.

## What this is

A DuckDB database running **inside a Cloudflare Durable Object**, reachable over
DuckDB's own **quack** protocol. The repository is two things:

1. **The packaging**: DuckDB's wasm build, patched so it can run in `workerd`
   with no Web Worker, no `fetch` of the module, no dynamic extensions, no
   filesystem and no threads.
2. **A deployable proof**: a Worker + Durable Object that opens one database,
   serves `/quack`, and hands a local DuckDB the address and token it needs.

`PATCHES.md` is the deep explanation of (1). `CONTEXT.md` is the glossary.
Read both before changing engine-level code.

## Golden rules

- **Never edit `src/duckdb-wasm/duckdb-base.js` or `.wasm` by hand.** They are
  build artifacts. Change a patch in `patches/` and rebuild with
  `scripts/duckdb-build.sh --sync`.
- **The patches are the source of truth.** If the vendored module and the
  patches disagree, the patches are right.
- **Do not commit `node_modules`, `.wrangler`, `.dev.vars`, or the upstream
  checkouts** (`duckdb-wasm/`, `duckdb-quack/`). They are ignored.
- **Run `pnpm typecheck` and `pnpm test` before calling a change done.** The
  test suite instantiates the real 27 MB module in `workerd`; it is the only
  thing that catches a bad link.
- **Use `queryAsync` for any statement that can reach the network** (`ATTACH
  'quack:…'`, remote reads). `query` is the synchronous entry point and will
  refuse with "cannot reach the network" rather than trap.

## Layout

```
src/worker.ts              the Worker router (public /quack, admin /token, /query, /flush)
src/do.ts                  DuckDBObject: routes + alarm around DuckDBStore
src/store.ts               DuckDBStore: module, image in KV, quack server
src/index.ts               the library surface (DuckDB, DuckDBStore, SigV4)
src/duckdb-wasm/           the vendored module + bindings.ts + sigv4.ts + seed.data
patches/duckdb/            patches applied to duckdb-wasm (and its duckdb submodule)
patches/quack/             patches applied to duckdb-quack
scripts/duckdb-build.sh    clone, patch, build, verify, sync the module
scripts/deploy.sh          deploy, set ADMIN_TOKEN, prompt to run the proof
examples/proof.mjs         write/read via HTTP, print the quack address + token
test/                      in-workerd tests (module, JSPI transport, quack protocol, SigV4)
wrangler.jsonc             deploy config (Worker + Durable Object + wasm/data rules)
wrangler.test.jsonc        test config (no Durable Object)
```

## Setup

```sh
pnpm setup     # install, create .dev.vars, typecheck, test
```

Or the pieces:

```sh
pnpm install
cp .dev.vars.example .dev.vars
pnpm typecheck
pnpm test
```

Node 20+ and pnpm 12. `wrangler` and `vitest` come from `devDependencies`.

## Run it locally

```sh
cp .dev.vars.example .dev.vars   # ADMIN_TOKEN=dev-token
pnpm dev                         # http://localhost:8787
```

Then:

```sh
node examples/proof.mjs http://localhost:8787 dev-token
node examples/proof.mjs http://localhost:8787 dev-token --connect
```

`--connect` tries the local `duckdb` CLI, then a 2.0.1 Python client. quack's
wire format is versioned, so the client must be DuckDB 2.0.1; if the CLI is
older, make a venv:

```sh
python3 -m venv .venv
.venv/bin/pip install duckdb==2.0.1
DUCK_DO_PYTHON=.venv/bin/python node examples/proof.mjs … --connect
```

`pnpm dev` runs the real module in `workerd` via Miniflare. The first request to
`/token` or `/query` instantiates the module (a few hundred ms).

## Deploy it

```sh
pnpm deploy
```

`scripts/deploy.sh` checks `wrangler whoami`, prompts for an admin token
(default: random), deploys, sets the `ADMIN_TOKEN` secret, saves `.dev.vars`,
and offers to run `examples/proof.mjs`. It needs a Cloudflare login
(`pnpm exec wrangler login`).

**The module is ~7.7 MB gzipped.** A Workers paid plan is required (the free
plan's script limit is 3 MB gzipped).

## The system in one page

**The module.** `src/duckdb-wasm/duckdb-base.wasm` is DuckDB 2.0.1 compiled to
wasm_eh, `FILESYSTEM=0`, with `json`, `parquet`, `autocomplete`, `nanoarrow`,
`core_functions`, `quack`, `relate`, and optionally `birdshot`, statically
linked. `duckdb-base.js` is emscripten's glue, rewritten to an ES module with
`ENVIRONMENT_IS_NODE = false`.

**The bindings.** `bindings.ts` instantiates the `CompiledWasm` binding with
`instantiateWasm` (no `fetch`, no worker), drives the `duckdb_web_*` C API, and
owns the host-side filesystem: the database is a `Uint8Array` the host holds,
and DuckDB reads/writes through callbacks. `snapshot()` checkpoints and returns
that image; `restore()` hands it back on the next cold start.

**The Durable Object.** `src/do.ts` owns one `DuckDB`, one `#token`, and the
chunked image in `ctx.storage`. It exposes four routes: `/quack`, `/token`,
`/query`, `/flush`. It is single-threaded, which is exactly what DuckDB-in-wasm
is.

**Quack.** `quack` is DuckDB's storage-extension protocol. The object's quack
server has no listener: `DuckDB.quackHandleAsync(bytes, peer, token)` is the whole
seam. The Worker forwards `POST /quack` bytes and writes the response back with
`content-type: application/vnd.duckdb`. The quack token is checked *inside* the
protocol, so `/quack` is not behind `ADMIN_TOKEN`.

**Persistence.** `snapshot()` calls `CHECKPOINT` and returns the database file.
`#persist()` chunks it into `ctx.storage` (`image:0…n`, `image:chunks`). A write
through quack schedules an alarm 1.5 s out; `/query` and `/flush` persist
immediately. A checkpoint that fails (open transaction) is retried by the alarm.

## Common tasks

| task | do this |
|---|---|
| run the tests | `pnpm test` |
| typecheck | `pnpm typecheck` |
| run locally | `cp .dev.vars.example .dev.vars && pnpm dev` |
| deploy + proof | `pnpm deploy` |
| get a quack address/token | `curl -s "$URL/token" -H "authorization: Bearer $ADMIN_TOKEN"` |
| force persistence | `POST /flush` with the admin token |
| change the proof schema | edit the `CREATE TABLE` in `src/do.ts`; it is `IF NOT EXISTS` |
| rotate the admin token | `pnpm exec wrangler secret put ADMIN_TOKEN` |
| rotate the quack token | delete `quack:token` from DO storage, or add a migration |
| rebuild the module | `bash scripts/duckdb-build.sh --sync` (needs `emcc`, `cmake`, `ninja`, `ccache`) |

## Gotchas

- **`query` vs `queryAsync`.** `duckdb_web_query_run` is the synchronous export;
  calling a suspending import from it is a hard error. `queryAsync` uses
  `duckdb_web_query_run_async`, which is wrapped with `WebAssembly.promising`.
- **A wrapped export always returns a promise**, even when it does not suspend.
  That is why there are two entry points rather than one.
- **`useDirectIO` is not optional.** Without it a checkpoint writes the data
  blocks and loses the header block; a restored snapshot opens empty.
- **The seed is blank.** `FILESYSTEM=0` means the module cannot create a file, so
  `bindings.ts` clones `seed.data` for a database it has never seen.
- **`at` is a reserved word** in DuckDB. The proof column is `created_at`.
- **The local DuckDB needs quack, at the matching version.** `INSTALL quack;
  LOAD quack;` must work, and its protocol must match the server's DuckDB
  (2.0.1). A 1.5.x CLI installs quack successfully and then fails with
  `Serialization Error: Failed to deserialize`. `examples/proof.mjs --connect`
  detects the mismatch and falls back to a 2.0.1 Python client (`DUCK_DO_PYTHON`
  overrides the path).
- **One object, one database.** `OBJECT_NAME = "default"` in `src/worker.ts`.
  Multiple databases means multiple object names and a `DuckDB` per object.
- **The quack server is created lazily** on the first `/quack` request and lives
  with the object. A cold start recreates it from the stored token.
