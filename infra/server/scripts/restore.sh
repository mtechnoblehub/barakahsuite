#!/usr/bin/env bash
# Replaces the database with a backup: ./scripts/restore.sh backups/<file>.dump
# Used once to bring the data over from the old host (docs/deploy-aws.md, step 7) and to recover from a backup.
# The database is emptied and recreated, then the backup is loaded into it. The API is stopped meanwhile; when it starts
# again it applies any migration newer than the backup.
set -euo pipefail
cd "$(dirname "$0")/.."
file=${1:?usage: restore.sh backups/<file>.dump}
case "$file" in backups/*) ;; *) echo "Put the file in backups/ first"; exit 1 ;; esac
[ -f "$file" ] || { echo "No such file: $file"; exit 1; }
set -a; . ./.env; set +a

read -r -p "This REPLACES every row in the live database with $file. Type RESTORE to go on: " answer
[ "$answer" = RESTORE ] || { echo "Stopped; nothing changed."; exit 1; }

psql_admin() { docker compose exec -T postgres psql -v ON_ERROR_STOP=1 -q -U barakah_admin -d postgres -c "$1"; }

echo "1. Stop the API, then empty the database"
docker compose stop api
psql_admin 'DROP DATABASE IF EXISTS barakah WITH (FORCE)'
psql_admin 'CREATE DATABASE barakah'

echo "2. The roles and their rights on the new, empty database"
./scripts/roles.sh

echo "3. Load the backup"
# Owners and grants are kept: the roles have the same names on every host.
if docker compose exec -T postgres pg_restore -U barakah_admin -d barakah "/backups/${file#backups/}"; then
  echo "Loaded without errors."
else
  echo "pg_restore listed the errors above. Owners or grants for a role that only existed on the old host are harmless;"
  echo "anything about a table or its rows is not: fix that before going on."
  read -r -p "Start the API anyway? [y/N] " go
  [ "$go" = y ] || exit 1
fi

echo "4. Start the API"
docker compose up -d api
echo "It applies any newer migrations as it starts: docker compose logs -f api"
