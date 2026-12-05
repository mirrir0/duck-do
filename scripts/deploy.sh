#!/usr/bin/env bash
# Deploy the proof, then offer to run it.
#
# The only step that needs a human is the Cloudflare login and the choice of an
# admin token; everything else is `wrangler`. After the deploy it prints the
# quack address and token, and prompts before running `examples/proof.mjs`.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

WRANGLER=(pnpm exec wrangler)

if ! command -v pnpm >/dev/null 2>&1; then
  echo "error: pnpm is required (https://pnpm.io)" >&2
  exit 1
fi

if [ ! -d node_modules ]; then
  echo "== pnpm install =="
  pnpm install
fi

if ! "${WRANGLER[@]}" whoami >/dev/null 2>&1; then
  cat >&2 <<'EOF'
Not logged in to Cloudflare.

  pnpm exec wrangler login

then run this script again.
EOF
  exit 1
fi

ADMIN_TOKEN="${ADMIN_TOKEN:-}"
if [ -z "$ADMIN_TOKEN" ]; then
  if command -v openssl >/dev/null 2>&1; then
    default="$(openssl rand -hex 24)"
  else
    default="$(node -e 'console.log(require("node:crypto").randomBytes(24).toString("hex"))')"
  fi
  printf 'Admin token [%s]: ' "$default"
  read -r answer
  ADMIN_TOKEN="${answer:-$default}"
fi

echo
echo "== deploy =="
out="$("${WRANGLER[@]}" deploy 2>&1 | tee /dev/stderr)"
url="$(printf '%s\n' "$out" \
  | sed $'s/\x1b\\[[0-9;]*m//g' \
  | grep -Eo 'https://[A-Za-z0-9._-]+\.workers\.dev' \
  | tail -1 || true)"

if [ -z "$url" ]; then
  echo
  echo "Deployed, but the workers.dev URL was not in the output." >&2
  echo "Find it in the dashboard, then run:" >&2
  echo "  node examples/proof.mjs <url> '$ADMIN_TOKEN'" >&2
  exit 0
fi

echo
echo "== ADMIN_TOKEN =="
printf '%s' "$ADMIN_TOKEN" | "${WRANGLER[@]}" secret put ADMIN_TOKEN >/dev/null

# Local `pnpm dev` uses the same credential, so the two environments behave the
# same. `.dev.vars` is gitignored.
if [ ! -f .dev.vars ]; then
  printf 'ADMIN_TOKEN=%s\n' "$ADMIN_TOKEN" > .dev.vars
fi

cat <<EOF

Deployed:    $url
Admin token: $ADMIN_TOKEN
Saved to:    .dev.vars (gitignored)

The quack address and token:
  curl -s "$url/token" -H "authorization: Bearer $ADMIN_TOKEN"

To also connect a local DuckDB 2.0.1 over quack:
  node examples/proof.mjs "$url" "$ADMIN_TOKEN" --connect

EOF

printf 'Run the proof now? [Y/n] '
read -r answer
case "${answer:-Y}" in
  [Yy]*)
    node examples/proof.mjs "$url" "$ADMIN_TOKEN"
    ;;
  *)
    echo
    echo "Later:"
    echo "  node examples/proof.mjs '$url' '$ADMIN_TOKEN'"
    ;;
esac
