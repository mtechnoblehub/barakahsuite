#!/usr/bin/env bash
# The hourly read-only check of the live platform (scripts/production-check.mjs), run from cron (scripts/setup.sh).
# Needs check.env beside .env, readable only by this user (chmod 600):
#   CHECK_API_URL=https://api.<domain>
#   CHECK_EMAIL=demo@barakahsuite.com
#   CHECK_PASSWORD=...
#   CHECK_TOTP_SECRET=...    (once the demo account uses two-step sign-in)
set -euo pipefail
cd "$(dirname "$0")/.."
[ -f check.env ] || { echo "$(date -u +%FT%TZ) skipped: no check.env (see this script's header)"; exit 0; }
exec docker run --rm --env-file check.env -v "$PWD/scripts:/scripts:ro" node:24-slim \
  node /scripts/production-check.mjs "$@"
