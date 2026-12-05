# duck-do

A DuckDB database hosted inside a Cloudflare Durable Object, reachable over
DuckDB's quack protocol. This is the vocabulary the project uses for that.

## Language

### The engine and its build

**Module**:
The compiled DuckDB WebAssembly artifact together with the glue that
instantiates it. It is a build output, never edited directly.
_Avoid_: wasm binary, engine binary

**Patch**:
A diff applied to an upstream checkout to make the module build or behave on
this platform. Patches are the source of truth; the module is their result.
_Avoid_: change, modification

**Extension**:
A DuckDB feature compiled into the module. On this platform an extension that is
not linked does not exist.
_Avoid_: plugin, add-on

**Seed**:
A blank database written outside the module, used as the starting image because
the module cannot create a file.
_Avoid_: template, empty database

### The host side

**Binding**:
The host-side driver that instantiates the module, opens a database and runs
statements against it in-thread.
_Avoid_: wrapper, adapter, SDK

**Image**:
The bytes of a database file as the host holds them. The host is the only
holder; the engine reads and writes through it.
_Avoid_: file, blob

**Snapshot**:
A checkpointed image — the unit of durability. A snapshot restores to the same
database; an image taken without a checkpoint does not.
_Avoid_: backup, dump

**Entry point**:
An exported engine function the host can call. A synchronous entry point may not
wait on I/O; an asynchronous entry point may suspend and resume.
_Avoid_: endpoint, export

**Transport**:
The bridge that gives the engine's synchronous HTTP interface an asynchronous
network underneath it.
_Avoid_: client, proxy

### The protocol

**Quack**:
DuckDB's own client/server protocol, implemented as a storage extension. A write
through quack travels to the owner during the statement.
_Avoid_: RPC, federation

**Peer**:
A remote database that a client attaches and addresses as a catalog.
_Avoid_: remote, server, target

**Quack token**:
The credential a peer checks inside the quack protocol. It is distinct from the
host's admin token.
_Avoid_: API key, secret

### The deployment

**Durable Object**:
The single-threaded, storage-backed compute unit that owns one database.
_Avoid_: container, instance, VM

**Admin token**:
The host's own credential, authorising the admin routes. It never authorises a
quack request.
_Avoid_: password, bearer token

**Proof**:
The deployable example: it serves a database over quack and returns the address
and token a local DuckDB uses to connect.
_Avoid_: demo, sample
