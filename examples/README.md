# Examples

## `proof.mjs`

The deployable proof, in three steps:

1. writes and reads a row through `POST /query`, so the remote engine is shown
   to work over plain HTTP;
2. calls `GET /token` and prints the quack address and token a local DuckDB
   needs;
3. with `--connect`, runs the local `duckdb` CLI against that address and writes
   a row through quack.

```sh
node examples/proof.mjs <url> <admin-token> [--connect]

# or, after `pnpm dev`:
node examples/proof.mjs http://localhost:8787 dev-token

# or from the environment:
DUCK_DO_URL=https://duck-do.example.workers.dev \
ADMIN_TOKEN=… \
  node examples/proof.mjs --connect
```

### What the local DuckDB needs

The quack extension, and a protocol that matches the server (**DuckDB 2.0.1**).

```sh
duckdb -c "INSTALL quack; LOAD quack;"
```

quack's wire format is versioned. A 1.5.x CLI will install quack and then fail
with `Serialization Error: Failed to deserialize: expected end of object` — the
client and server do not speak the same protocol. Use a 2.0.1 client:

```sh
python3 -m venv .venv
.venv/bin/pip install duckdb==2.0.1
DUCK_DO_PYTHON=.venv/bin/python node examples/proof.mjs <url> <token> --connect
```

If you built the quack extension yourself, load the file directly instead of
`INSTALL`:

```sql
LOAD '/path/to/quack.duckdb_extension';
```

### What "works" means

The proof writes `id = 1` through the Worker and, with `--connect`, `id = 2`
through quack from the local CLI. `SELECT * FROM remote.proof ORDER BY id`
returns both. A write through quack lands on the Durable Object **during** the
statement — that is the difference between quack and a federated read.
