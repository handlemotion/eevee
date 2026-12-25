#!/usr/bin/env bash
# Reads the Doppler config that $DOPPLER_TOKEN (a service token scoped to one config) grants.
# Never prints values except in the format a caller pipes onward.
#   doppler.sh mask           ::add-mask:: every value (run unpiped, first, in each step)
#   doppler.sh json           {"NAME": "VALUE"}, passed directly to the sync
# Doppler's own DOPPLER_* metadata keys are always left out.
set -euo pipefail
: "${DOPPLER_TOKEN:?DOPPLER_TOKEN is not set}"

secrets="$(curl -fsS -H "Authorization: Bearer $DOPPLER_TOKEN" \
  "https://api.doppler.com/v3/configs/config/secrets/download?format=json")"
own() { jq 'with_entries(select(.key | startswith("DOPPLER_") | not))' <<<"$secrets"; }

case "${1:-}" in
  mask) own | jq -r 'with_entries(select(.key | startswith("WORKER_VAR_") | not)) | .[] | select(. != "") | split("\n")[] | select(. != "") | "::add-mask::" + .' ;;
  json) own ;;
  *)
    echo "usage: doppler.sh mask|json" >&2
    exit 2
    ;;
esac
