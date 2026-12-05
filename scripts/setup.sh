#!/usr/bin/env bash
# One-command onboarding: install, configure local dev, and prove the toolchain.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

if ! command -v pnpm >/dev/null 2>&1; then
  echo "error: pnpm is required (https://pnpm.io)" >&2
  exit 1
fi

if [ ! -d node_modules ]; then
  echo "== pnpm install =="
  pnpm install
fi

if [ ! -f .dev.vars ]; then
  echo "== .dev.vars =="
  cp .dev.vars.example .dev.vars
  echo "created .dev.vars (ADMIN_TOKEN=dev-token)"
fi

echo "== typecheck =="
pnpm typecheck

echo "== tests =="
pnpm test

cat <<'EOF'

Ready.

  pnpm dev
  node examples/proof.mjs http://localhost:8787 dev-token

To connect a local DuckDB over quack, it must be DuckDB 2.0.1. If your CLI is
older, get a matching Python client:

  python3 -m venv .venv
  .venv/bin/pip install duckdb==2.0.1
  node examples/proof.mjs http://localhost:8787 dev-token --connect

Deploy when ready:

  pnpm deploy
EOF
