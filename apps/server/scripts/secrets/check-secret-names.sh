#!/usr/bin/env bash
# Refuses a sync from a Doppler config that is missing a secret the Worker has: `wrangler secret bulk` never
# deletes, so a short config would not remove anything, but it means Doppler is not the full record yet and its
# other values may be stale. Compares names only; no value is read from Cloudflare (it can't be) or printed.
#   check-secret-names.sh <worker>    needs DOPPLER_TOKEN, CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID
set -euo pipefail
worker="${1:?worker name}"
here="$(dirname "$0")"
doppler="$(bash "$here/doppler.sh" json | jq -r 'keys[]' | sort)"
worker_names="$(curl -fsS -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
  "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/workers/scripts/$worker/secrets" |
  jq -r '.result[].name' | sort)"
missing="$(comm -13 <(echo "$doppler") <(echo "$worker_names"))"
if [ -n "$missing" ]; then
  echo "Doppler is missing these Worker secrets; add them before syncing:" >&2
  echo "$missing" >&2
  exit 1
fi
echo "Doppler has all $(echo "$worker_names" | wc -l) Worker secrets; it adds $(comm -23 <(echo "$doppler") <(echo "$worker_names") | grep -c . || true) new."
