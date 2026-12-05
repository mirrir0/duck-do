#!/usr/bin/env node
/**
 * The proof.
 *
 * 1. Writes and reads a row through the Worker's admin SQL endpoint, so the
 *    remote engine is shown to work over plain HTTP.
 * 2. Asks the object for the quack address and token a *local* DuckDB needs.
 * 3. With `--connect`, runs the local `duckdb` CLI against that address — a
 *    write through quack lands on the Durable Object during the statement.
 *
 * Usage:
 *   node examples/proof.mjs <url> <admin-token> [--connect]
 *   DUCK_DO_URL=… ADMIN_TOKEN=… node examples/proof.mjs --connect
 */

import { spawnSync } from "node:child_process";

const args = process.argv.slice(2);
const connect = args.includes("--connect");
const positional = args.filter((arg) => !arg.startsWith("--"));
const base = positional[0] ?? process.env.DUCK_DO_URL;
const admin = positional[1] ?? process.env.ADMIN_TOKEN;

if (!base || !admin) {
  console.error(
    [
      "usage: node examples/proof.mjs <url> <admin-token> [--connect]",
      "   or: DUCK_DO_URL=… ADMIN_TOKEN=… node examples/proof.mjs [--connect]",
      "",
      "The admin token is the one scripts/deploy.sh set as ADMIN_TOKEN.",
    ].join("\n"),
  );
  process.exit(1);
}

const origin = new URL(base).origin;
const auth = { authorization: `Bearer ${admin}` };

async function request(path, init = {}) {
  const response = await fetch(new URL(path, origin), init);
  const text = await response.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  if (!response.ok) {
    const detail = typeof body === "string" ? body : JSON.stringify(body);
    throw new Error(`${init.method ?? "GET"} ${path} -> ${response.status}: ${detail}`);
  }
  return body;
}

const sql = (statement) =>
  request("/query", {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify({ sql: statement }),
  });

console.log(`== duck-do at ${origin} ==\n`);

const health = await request("/health");
if (!health.ok) throw new Error("the worker is not healthy");

// 1. The remote engine, through the Worker's own endpoint.
await sql("DELETE FROM proof WHERE id = 1");
await sql("INSERT INTO proof (id, note) VALUES (1, 'hello from the worker')");
const remote = await sql("SELECT id, note FROM proof ORDER BY id");
console.log("Worker SQL:");
console.log(JSON.stringify(remote, null, 2), "\n");

// 2. The quack address and token a local DuckDB uses.
const info = await request("/token", { headers: auth });
console.log("Quack address:");
console.log(`  ${info.address}`);
console.log("Quack token:");
console.log(`  ${info.token}\n`);
console.log("Local DuckDB:");
console.log(
  info.local
    .split("\n")
    .map((line) => `  ${line}`)
    .join("\n"),
);
console.log();

// 3. Optionally prove it with a local DuckDB 2.0.1.
if (connect) {
  const sql = [
    "INSTALL quack;",
    "LOAD quack;",
    info.attach,
    // Warm the remote catalog before a write: the first statement after
    // ATTACH can see an empty table while the catalog loads.
    "SELECT count(*) FROM remote.proof;",
    "DELETE FROM remote.proof WHERE id = 2;",
    "INSERT INTO remote.proof (id, note) VALUES (2, 'hello from local duckdb');",
    "SELECT id, note FROM remote.proof ORDER BY id;",
  ].join("\n");

  // The Python client is the reliable way to get a 2.0.1 quack extension on a
  // machine whose CLI is older; quack's wire format is versioned.
  const py = [
    "import sys, duckdb",
    "token, address = sys.argv[1], sys.argv[2]",
    "con = duckdb.connect()",
    "con.execute('INSTALL quack')",
    "con.execute('LOAD quack')",
    "con.execute(f\"ATTACH '{address}' AS remote (TYPE quack, TOKEN '{token}')\")",
    "con.execute('SELECT count(*) FROM remote.proof')",
    "con.execute('DELETE FROM remote.proof WHERE id = 2')",
    "con.execute(\"INSERT INTO remote.proof (id, note) VALUES (2, 'hello from local duckdb')\")",
    "print(con.execute('SELECT id, note FROM remote.proof ORDER BY id').fetchall())",
  ].join("\n");

  const cli = spawnSync("duckdb", ["--version"], { encoding: "utf8" });
  if (cli.status === 0) {
    const version = cli.stdout.trim();
    console.log(`Local CLI: ${version}`);
    if (version.includes("v2.0.1")) {
      const run = spawnSync("duckdb", ["-no-agent", "-c", sql], { stdio: "inherit" });
      if (run.status === 0) process.exit(0);
    } else {
      console.log("The CLI is not 2.0.1, so its quack extension speaks a different");
      console.log("wire format. Looking for a 2.0.1 Python client...\n");
    }
  }

  const candidates = [process.env.DUCK_DO_PYTHON, ".venv/bin/python", "python3"].filter(Boolean);
  for (const candidate of candidates) {
    const check = spawnSync(candidate, ["-c", "import duckdb; print(duckdb.__version__)"], {
      encoding: "utf8",
    });
    if (check.status !== 0) continue;
    const version = check.stdout.trim();
    console.log(`Local Python: ${candidate} (duckdb ${version})`);
    if (version !== "2.0.1") continue;
    const run = spawnSync(candidate, ["-c", py, info.token, info.address], { stdio: "inherit" });
    if (run.status === 0) process.exit(0);
  }

  console.log(
    [
      "",
      "The local DuckDB could not attach over quack.",
      "",
      "quack's protocol must match the server's DuckDB (2.0.1). Get a matching",
      "client, then run this again:",
      "",
      "  python3 -m venv .venv",
      "  .venv/bin/pip install duckdb==2.0.1",
      "  node examples/proof.mjs <url> <admin-token> --connect",
      "",
      "If you already have a 2.0.1 CLI, put it on PATH. If you built the quack",
      "extension yourself, load the file directly instead of INSTALL:",
      "",
      "  LOAD '/path/to/quack.duckdb_extension';",
      "",
      `The address and token are still valid: ${info.address}`,
    ].join("\n"),
  );
  process.exit(1);
}
