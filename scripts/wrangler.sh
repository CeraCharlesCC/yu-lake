#!/bin/sh
set -eu

ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
ENV_FILE="$ROOT_DIR/.env.cloudflare"

if [ ! -f "$ENV_FILE" ]; then
  echo "Missing $ENV_FILE" >&2
  echo "Copy .env.cloudflare.example to .env.cloudflare and add this project's credentials." >&2
  exit 1
fi

# This file is local and ignored by Git. Keep it to simple KEY=value assignments.
set -a
. "$ENV_FILE"
set +a

: "${CLOUDFLARE_ACCOUNT_ID:?Set CLOUDFLARE_ACCOUNT_ID in .env.cloudflare}"
: "${CLOUDFLARE_API_TOKEN:?Set CLOUDFLARE_API_TOKEN in .env.cloudflare}"

case "$CLOUDFLARE_ACCOUNT_ID" in
  *[!0-9a-fA-F]* )
    echo "CLOUDFLARE_ACCOUNT_ID must be a hexadecimal Cloudflare account ID." >&2
    exit 1
    ;;
esac

cd "$ROOT_DIR/worker"
exec npx wrangler "$@"
