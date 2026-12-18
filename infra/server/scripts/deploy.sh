#!/usr/bin/env bash
# Releases one version: ./scripts/deploy.sh <tag>    (the tag is the commit the images were built from)
# Run by .github/workflows/deploy.yml after it pushes the images; run it by hand with an older tag to roll back.
# Migrations only move forward: rolling back to a version older than the database works only while the change is additive.
set -euo pipefail
cd "$(dirname "$0")/.."
tag=${1:?usage: deploy.sh <tag>}
[ -f .env ] && [ -f api.env ] || { echo ".env and api.env must be in $PWD (docs/deploy-aws.md, step 5)"; exit 1; }
set -a; . ./.env; set +a

previous=$TAG
sed -i "s/^TAG=.*/TAG=$tag/" .env
export TAG=$tag
echo "Releasing $tag (was $previous)"

echo "1. Pull the new images"
docker compose pull --quiet api web site admin partners

echo "2. The database, Redis, the virus scanner and the front door"
docker compose up -d --wait postgres redis
docker compose up -d clamav caddy
# a changed Caddyfile is a bind mount, which `up` does not notice
for i in $(seq 1 10); do
  docker compose exec -T caddy caddy reload --config /etc/caddy/Caddyfile >/dev/null 2>&1 && break
  [ "$i" = 10 ] && { docker compose exec -T caddy caddy validate --config /etc/caddy/Caddyfile; exit 1; }
  sleep 2
done

echo "3. Database roles (creates them the first time, then keeps their passwords in step with .env)"
./scripts/roles.sh

echo "4. The apps (the API applies new migrations as it starts)"
docker compose up -d --remove-orphans

echo "5. Wait for the API to answer ready"
for _ in $(seq 1 60); do
  status=$(docker inspect -f '{{.State.Health.Status}}' "$(docker compose ps -q api)" 2>/dev/null || echo starting)
  if [ "$status" = healthy ]; then
    # images unused for a week go; recent ones stay so a rollback needs no download
    docker image prune -af --filter until=168h >/dev/null
    echo "Release $tag is live."
    exit 0
  fi
  sleep 5
done
echo "The API did not become ready within 5 minutes. Its last lines:"
docker compose logs --tail 60 api
echo "To go back to the previous release: ./scripts/deploy.sh $previous"
exit 1
