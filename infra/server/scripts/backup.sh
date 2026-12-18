#!/usr/bin/env bash
# Copies the whole database to backups/ and then to the S3 backup bucket. Runs nightly from cron (scripts/setup.sh);
# run it by hand before anything risky. The newest 3 stay on the server; S3 keeps them as long as its lifecycle rule says.
set -euo pipefail
cd "$(dirname "$0")/.."
set -a; . ./.env; set +a

name="barakah-$(date -u +%Y%m%dT%H%M%SZ).dump"
docker compose exec -T postgres pg_dump -U barakah_admin -d barakah --format=custom > "backups/$name.part"
mv "backups/$name.part" "backups/$name"
echo "$(date -u +%FT%TZ) saved backups/$name ($(du -h "backups/$name" | cut -f1))"

if [ -n "${BACKUP_BUCKET:-}" ]; then
  docker run --rm -v "$PWD/backups:/backups:ro" \
    -e AWS_ACCESS_KEY_ID="$BACKUP_AWS_ACCESS_KEY_ID" -e AWS_SECRET_ACCESS_KEY="$BACKUP_AWS_SECRET_ACCESS_KEY" \
    amazon/aws-cli s3 cp "/backups/$name" "s3://$BACKUP_BUCKET/postgres/$name" --region "$BACKUP_AWS_REGION" --only-show-errors
  echo "$(date -u +%FT%TZ) copied to s3://$BACKUP_BUCKET/postgres/$name"
else
  echo "WARNING: BACKUP_BUCKET is not set, so this backup is only on this server and is lost with it."
fi

ls -1t backups/barakah-*.dump | tail -n +4 | xargs -r rm --
