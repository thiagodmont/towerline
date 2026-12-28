#!/bin/sh
# Publishes towerline.dev to Cloudflare: the site's checks and static build first, then `wrangler deploy`.
# It publishes only from a machine signed in to the site's Cloudflare account (wrangler.jsonc's account_id). Towerline
# sends it only to one labelled `cloudflare` (.towerline/towerline.yml); on one that isn't signed in to that account all
# the same (another's label, or by hand), it says so and passes, publishing nothing.
set -eu
cd "$(dirname "$0")/.."
export WRANGLER_HIDE_BANNER=true WRANGLER_SEND_METRICS=false

account=$(sed -n 's/.*"account_id": *"\([0-9a-f]*\)".*/\1/p' wrangler.jsonc)
if ! pnpm exec wrangler whoami 2>/dev/null | grep -q "$account"; then
  echo "site/deploy: this machine isn't signed in to towerline.dev's Cloudflare account: nothing published" >&2
  exit 0
fi

pnpm -s check
pnpm exec wrangler deploy
