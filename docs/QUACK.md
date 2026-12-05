# Quack: a database that writes through another

How DuckDB databases attach each other over quack, why it took three separate
fixes to make it work in a Worker, and what it does not do.

Written against `duckdb-quack` at `3bc63c0` — the commit DuckDB 2.0.1's own CI
pins — inside duckdb-wasm `main` @ `8963e7a`.

## What it is

Quack is DuckDB's own client/server protocol, implemented as a **storage
extension**: a catalog with a transaction manager and a physical insert behind
it. That is what makes `INSERT INTO remote.t` a synchronous write that travels to
the owner while the statement runs.

A federated link cannot do that, for a reason no amount of polish removes. It
reads the peer's rows before the statement and applies a difference afterwards,
so:

- a write cannot happen *during* a statement, because DuckDB runs to completion
  inside wasm and cannot await a peer;
- no transaction can span two databases.

Quack closes both gaps, and it is the only thing here that does.

## The three pieces

Each was a separate blocker. Only the third was expected.

### 1. A server with no listener

Quack's HTTP handler is a thin shell:

```cpp
auto response = HandleMessage(stream, req.remote_addr);
auto raw = response->RawPayload();          // already serialized
res.set_content_provider(size, "application/vnd.duckdb", …);
```

`HandleMessage` is the whole protocol, and `QuackServer`'s constructor binds
nothing — binding lives in the `HttpQuackServer` subclass, which a Worker cannot
have. So the listener is dropped, and the host carries the bytes:

```
client DO (wasm)  --POST /quack-->  Worker  -->  target DO
target DO: HandleMessage(bytes, peer) -> bytes  --200-->  back
```

That is `quack_web.cpp` in the extension and `duckdb_web_quack_*` in the module.
Nothing above the extension parses the protocol.

### 2. A server that runs single-threaded

Quack drives each statement on a worker thread and streams batches from a
byte-bounded buffer, so the handler can answer before the query finishes. A
Worker has no threads.

The statement now runs inline, after the statement lock is released, against an
**unbounded** buffer (`QuackClaimBuffer` treats capacity 0 as no limit). The
statement completes instead of blocking on a consumer that cannot exist, and
streaming still works — the batches are already there when `FETCH` asks for them.

Two smaller uses of threads had to go the same way: cache teardown and storage
teardown, both of which existed only to avoid joining a listener.

The HMAC key is a separate problem. DuckDB derives it from the database's
encryption util; wasm has no entropy source, and mbedtls refuses to invent one
unless told to be unsafe. The key comes from `crypto.getRandomValues` through the
host instead — and not only the key: connection ids are generated the same way,
which is why the first round trip reached the server and then failed *inside* it.

### 3. A client that can wait

DuckDB's `HTTPUtil` is a synchronous C++ interface. duckdb-wasm satisfied it with
synchronous `XMLHttpRequest`, which a Worker does not have — so the client could
not send at all, and the failure read like a network fault.

JSPI closes it. The transport calls an import named `__asyncjs__*`, which
emscripten wraps with `WebAssembly.Suspending`; the JavaScript behind it returns
a promise, the wasm stack suspends, and it resumes when the response arrives.
From C++ the call is still an ordinary synchronous call. No Asyncify, no threads,
no size penalty.

The five duplicated `EM_ASM` blocks in `http_wasm.cc` — `Get`, `Head`, `Post`,
`Put`, `Delete`, each carrying its own copy of the response layout and drifting
apart — are now one `HostFetch` and one layout.

## Two entry points, not one

A wrapped export **always** returns a promise, even when it never suspends. That
was measured, not assumed (`test/workerd/jspi-emscripten.test.ts`). So the query
entry point is split rather than converted:

| export | may suspend | used for |
|---|---|---|
| `duckdb_web_query_run` | no | every statement that cannot reach a peer |
| `duckdb_web_query_run_async` | yes | statements that can |

Calling a suspending import from the synchronous export is a hard error *at the
call*, before any JavaScript runs, so the check lives in C++: a statement that
reaches the network through the synchronous path is refused with a message naming
the reason instead of trapping.

The host decides per statement. A deliberately blunt policy is enough — with a
peer attached, every statement takes the asynchronous path — because a `COMMIT`
has to be able to flush a remote write and a bare `BEGIN` is what starts one.

## How a target is addressed

Quack's client posts to a fixed path on the host it was given:

```cpp
auto request_url = uri.Http() + "/quack";   // https://host:port/quack
```

The URL carries no database identity. Rather than patch that, the identity
travels in a header the client's secret adds:

```sql
CREATE SECRET (TYPE quack, TOKEN '…',
               EXTRA_HTTP_HEADERS MAP {'X-Target': '…'})
```

So `POST /quack` is a root route, the host reads the header and forwards the body
untouched, and not one line of quack had to change to address one object among
many. The token is checked by the server *inside* the protocol, which is why that
route is not behind the host's own credentials.

This is a host convention, not part of quack. The module exposes only bytes in,
bytes out.

## Using it

Attach a peer with the target's token, then write to it as if it were a local
table:

```sql
ATTACH 'quack:host:443' AS warehouse (TYPE quack, TOKEN '…');

INSERT INTO warehouse.shipment VALUES (3, 'Algeciras');
BEGIN;
INSERT INTO warehouse.shipment VALUES (4, 'Gdansk');
ROLLBACK;   -- nothing was added, on either side
```

The host's HTTP endpoint supplies the token and the routing header; the module
supplies `quackHandleAsync()` and the per-statement choice of entry point.

## What it does not do

- **Only DuckDB.** The protocol is DuckDB's, and a peer is a catalog, not a
  relation.
- **A peer is a link, not a snapshot.** It is held in memory, and an object that
  restarts has to attach again. Nothing about it is written down, which is also
  why the peer's token never lands in storage.
- **The statement holds the object.** While one object awaits a peer, it cannot
  answer anyone else. That is the same hazard as a federated read, and the same
  mitigation: a timeout.
- **Results are buffered whole.** The server runs statements against an unbounded
  buffer, so a very large result is memory, not a stream. A bounded mode would
  need a producer that can yield, which is the thing single-threaded wasm cannot
  do.
- **No cross-database two-phase commit.** Quack's transaction manager commits on
  the owner; if the client dies between the owner's commit and its own, the two
  disagree. A `ROLLBACK` that reaches the owner is proven; a crash in that window
  is not handled.

## Where the code is

| | |
|---|---|
| `patches/quack/0002` | the extension: listener dropped, `HandleMessage` exposed, `quack_web.cpp`, single-threaded statement driving, host CSPRNG |
| `patches/duckdb/0012` | the 2.0 `lib/` port, JSPI link flags, `useDirectIO` |
| `patches/duckdb/0014` | static-link list, archive, describe registration, the `duckdb_web_quack_*` seam and `duckdb_web_query_run_async` |
| `patches/duckdb/0015` | quack no longer needs vcpkg; OpenSSL was only for the listener |
| `patches/duckdb/0016` | the suspending `fetch` transport (`lib/src/host_bridge.js`) and one `HostFetch` in `lib/src/http_wasm.cc` |
| `src/duckdb-wasm/bindings.ts` | `quackHandleAsync()`, `queryAsync()`, and the buffer-backed filesystem |

Tests: `test/workerd/quack.test.ts` (protocol, against a second instance),
`test/workerd/http-jspi.test.ts` (the transport, against a real host),
`test/workerd/jspi.test.ts` and `jspi-emscripten.test.ts` (the runtime
capabilities all of this rests on).

The host side — `peerAttach`, the `/quack` route, the target header — lives in
[`durelate`](https://github.com/mirrir0/durelate), not here.

## Reproducing the module

```bash
git clone https://github.com/duckdb/duckdb-quack ~/src/duckdb-quack
git -C ~/src/duckdb-quack checkout 3bc63c01f80a13d57ca02a721dd13908c1d934c1
git -C ~/src/duckdb-quack apply patches/quack/0002-client-only-and-server-seam.patch

# duckdb-wasm at the pinned commit with patches/duckdb applied, then:
bash scripts/duckdb-build.sh --sync
```

The script finds the checkout on its own, and fails rather than quietly building a
module without quack — a module without it is a module that cannot attach a peer.
