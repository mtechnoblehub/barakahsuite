#!/usr/bin/env bash
# Creates the database roles the application signs in as, or brings their passwords in step with .env. Safe to repeat.
# Called by deploy.sh and restore.sh; expects .env to be loaded and the postgres service to be running.
set -euo pipefail
cd "$(dirname "$0")/.."
docker compose run --rm --no-deps \
  -e DATABASE_ADMIN_URL="postgres://barakah_admin:$DB_ADMIN_PASSWORD@postgres:5432/barakah" \
  -e BARAKAH_MIGRATOR_PASSWORD="$DB_MIGRATOR_PASSWORD" \
  -e BARAKAH_APP_PASSWORD="$DB_APP_PASSWORD" \
  -e BARAKAH_WORKER_PASSWORD="$DB_WORKER_PASSWORD" \
  -e BARAKAH_PLATFORM_PASSWORD="$DB_PLATFORM_PASSWORD" \
  api node dist/db/bootstrap-cli.js
