#!/usr/bin/env bash
# Restore the seeded snapshot between runs (docs/RUNNER.md sequencing).
set -euo pipefail

ADAPTER_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ADAPTER_DIR"

if [[ -f .env ]]; then
  set -a
  # shellcheck disable=SC1091
  . ./.env
  set +a
fi

SNAPSHOT_DIR="${SNAPSHOT_DIR:-fixtures/snapshot}"
COMPOSE=(docker compose -f compose.yml)
log() { printf '[reset] %s\n' "$*"; }

if [[ ! -f "$SNAPSHOT_DIR/bagisto.sql" ]]; then
  echo "[reset] missing $SNAPSHOT_DIR/bagisto.sql; run fixtures/snapshot.sh after seeding" >&2
  exit 1
fi

log "flushing Redis (cache/session/queue are reconstructible)"
${COMPOSE[*]} exec -T redis redis-cli FLUSHALL

log "restoring MySQL"
${COMPOSE[*]} exec -T mysql sh -c \
  'exec mysql -u"$MYSQL_USER" -p"$MYSQL_PASSWORD" "$MYSQL_DATABASE"' \
  < "$SNAPSHOT_DIR/bagisto.sql"

if [[ -f "$SNAPSHOT_DIR/media.tar" ]]; then
  log "restoring product media"
  ${COMPOSE[*]} exec -T app sh -c \
    'rm -rf /var/www/bagisto/storage/app/public && mkdir -p /var/www/bagisto/storage/app/public && tar -xf - -C /var/www/bagisto/storage/app/public' \
    < "$SNAPSHOT_DIR/media.tar"
fi

log "clearing caches and recycling queue workers"
${COMPOSE[*]} exec -T app php artisan optimize:clear
${COMPOSE[*]} exec -T app php artisan queue:restart || true

log "done"
