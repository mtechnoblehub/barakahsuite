#!/usr/bin/env bash
# Proves the backups can really be restored, without touching the live database: ./scripts/restore-drill.sh
# Takes the newest backup from the S3 bucket (the copy that survives losing this server; the newest one here when no
# bucket is set), loads it into a throwaway PostgreSQL that has no network, and checks it: the load ends without
# errors, the backup is recent, and the main tables hold about what the live database holds. Then it throws it all away.
# Runs on the 1st of every month from cron (scripts/setup.sh); run it by hand after changing anything about backups.
# Exits non-zero when the drill fails, and the last line of backups/restore-drill.log says why.
set -euo pipefail
cd "$(dirname "$0")/.."
set -a; . ./.env; set +a

MAX_AGE_HOURS=${MAX_AGE_HOURS:-36}
name="barakah-restore-drill-$$"
work="$(mktemp -d "${TMPDIR:-/tmp}/barakah-drill.XXXXXX")"
cleanup() {
  docker rm -f "$name" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT
say() { echo "$(date -u +%FT%TZ) $*"; }
fail() { say "DRILL FAILED: $*"; exit 1; }

say "1. The newest backup"
if [ -n "${BACKUP_BUCKET:-}" ]; then
  aws() {
    docker run --rm -v "$work:/work" \
      -e AWS_ACCESS_KEY_ID="$BACKUP_AWS_ACCESS_KEY_ID" -e AWS_SECRET_ACCESS_KEY="$BACKUP_AWS_SECRET_ACCESS_KEY" \
      amazon/aws-cli "$@" --region "$BACKUP_AWS_REGION"
  }
  key=$(aws s3 ls "s3://$BACKUP_BUCKET/postgres/" | awk '{print $4}' | grep '^barakah-.*\.dump$' | sort | tail -n 1)
  [ -n "$key" ] || fail "no backup in s3://$BACKUP_BUCKET/postgres/"
  aws s3 cp "s3://$BACKUP_BUCKET/postgres/$key" "/work/$key" --only-show-errors
  file="$work/$key"
  say "   from S3: $key ($(du -h "$file" | cut -f1))"
else
  say "   WARNING: BACKUP_BUCKET is not set, so the drill uses the copy on this server, which is lost with it"
  local_file=$(ls -1t backups/barakah-*.dump 2>/dev/null | head -n 1 || true)
  [ -n "$local_file" ] || fail "no backup in backups/"
  cp "$local_file" "$work/"
  file="$work/$(basename "$local_file")"
fi

# the file's name carries when it was taken: barakah-YYYYMMDDTHHMMSSZ.dump
stamp=$(basename "$file" | sed -E 's/^barakah-([0-9]{8})T([0-9]{2})([0-9]{2})([0-9]{2})Z\.dump$/\1 \2:\3:\4/')
taken=$(date -u -d "$stamp" +%s 2>/dev/null) || fail "cannot read the date in $(basename "$file")"
age=$(( ($(date -u +%s) - taken) / 3600 ))
[ "$age" -le "$MAX_AGE_HOURS" ] || fail "the newest backup is $age hours old (more than $MAX_AGE_HOURS): is the nightly backup running?"
say "   taken $age hours ago"

say "2. Load it into a throwaway database (no network, gone afterwards)"
docker run -d --name "$name" --network none --memory 1g \
  -e POSTGRES_PASSWORD=drill -e POSTGRES_DB=drill -v "$work:/work:ro" postgres:17 >/dev/null
for i in $(seq 1 60); do
  docker exec "$name" pg_isready -U postgres -d drill >/dev/null 2>&1 && break
  [ "$i" = 60 ] && fail "the throwaway database did not start"
  sleep 1
done
# the row-level security policies name the application's roles, so they must exist; nobody can sign in as them here
for role in barakah_admin barakah_migrator barakah_app barakah_worker barakah_platform; do
  docker exec "$name" psql -U postgres -d drill -qc "CREATE ROLE $role NOLOGIN" >/dev/null
done
# owners and grants are left out: only the data and its structure are being proved
docker exec "$name" pg_restore -U postgres -d drill --no-owner --no-privileges --exit-on-error \
  "/work/$(basename "$file")" || fail "pg_restore stopped with an error"
say "   loaded without errors"

say "3. Compare it with the live database"
count() { # $1 = how to run psql, $2 = table; prints nothing when it cannot tell, rather than stopping the drill
  { $1 -tAc "SELECT count(*) FROM $2" 2>/dev/null || true; } | tr -d '[:space:]'
}
restored_psql="docker exec $name psql -U postgres -d drill"
live_psql="docker compose exec -T postgres psql -U barakah_admin -d barakah"
tables=$($restored_psql -tAc "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public'")
[ "${tables:-0}" -gt 50 ] || fail "only ${tables:-0} tables came back"
say "   $tables tables"
for t in tenants users journal_entries journal_lines sales_invoices schema_migrations; do
  r=$(count "$restored_psql" "$t"); l=$(count "$live_psql" "$t")
  [ -n "$r" ] || fail "table $t is missing from the backup"
  # the live database has moved on since the backup, so it may hold more, never fewer
  if [ -n "$l" ] && [ "$r" -gt "$l" ]; then fail "$t: $r rows in the backup but only $l live"; fi
  say "   $t: $r rows in the backup, ${l:-?} live"
done
[ "$(count "$restored_psql" tenants)" -gt 0 ] || fail "the backup has no businesses in it"
# the books themselves: every entry has its lines, and its debits equal its credits
uneven=$($restored_psql -tAc "SELECT count(*) FROM (SELECT e.id FROM journal_entries e LEFT JOIN journal_lines l ON l.entry_id = e.id GROUP BY e.id HAVING COALESCE(SUM(l.debit), 0) <> COALESCE(SUM(l.credit), 0) OR count(l.id) < 2) x")
[ "$uneven" = 0 ] || fail "${uneven:-?} journal entries in the backup do not balance"
say "   every journal entry balances"

say "RESTORE DRILL PASSED: $(basename "$file") can be restored"
