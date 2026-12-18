#!/usr/bin/env bash
# Idempotent canonical dataset load for Bagisto v2.5.2.
#
# Preconditions: stack deployed (docker compose up -d) and healthy.
# This script does NOT start or pull the stack.
set -euo pipefail

ADAPTER_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ADAPTER_DIR"

if [[ -f .env ]]; then
  set -a
  # shellcheck disable=SC1091
  . ./.env
  set +a
fi

COMPOSE=(docker compose -f compose.yml)

log() { printf '[seed] %s\n' "$*"; }

log "waiting for the app container"
for _ in $(seq 1 120); do
  if ${COMPOSE[*]} exec -T app php artisan --version >/dev/null 2>&1; then
    break
  fi
  sleep 5
done
${COMPOSE[*]} exec -T app php artisan --version

log "migrating (image is pre-installed; this is a no-op on a fresh stack)"
${COMPOSE[*]} exec -T app php artisan migrate --force

log "storage link"
${COMPOSE[*]} exec -T app php artisan storage:link || true

log "checking base install (channel present?)"
CHANNEL_COUNT="$(${COMPOSE[*]} exec -T mysql sh -c \
  'mysql -N -B -u"$MYSQL_USER" -p"$MYSQL_PASSWORD" "$MYSQL_DATABASE" -e "SELECT COUNT(*) FROM channels" 2>/dev/null' \
  | tr -d '\r' || true)"

if [[ -z "${CHANNEL_COUNT//[[:space:]]/}" || "${CHANNEL_COUNT//[[:space:]]/}" == "0" ]]; then
  log "empty database: running the Bagisto base seed (channel, locale, admin, attribute family)"
  ${COMPOSE[*]} exec -T app php artisan db:seed --force
fi

log "refreshing the autoloader for the mounted seeder (best effort)"
${COMPOSE[*]} exec -T app sh -lc \
  'if command -v composer >/dev/null 2>&1; then composer dump-autoload --optimize --no-interaction; fi' || true

log "running BenchDatasetSeeder (deterministic synthetic dataset)"
seed_log="$(mktemp)"
trap 'rm -f "$seed_log"' EXIT
${COMPOSE[*]} exec -T app php artisan db:seed \
  --class='Database\Seeders\BenchDatasetSeeder' \
  --force | tee "$seed_log"

handles_line="$(grep -o 'BENCH_HANDLES=.*' "$seed_log" | tail -1 || true)"
if [[ -z "$handles_line" ]]; then
  log "seeder did not emit BENCH_HANDLES; no handle manifest written"
else
  umask 077
  printf '%s\n' "${handles_line#BENCH_HANDLES=}" > fixtures/handles.json
  chmod 600 fixtures/handles.json
  log "wrote fixtures/handles.json (mode 600)"
fi

log "rebuilding product/search/price/inventory indices"
if ! ${COMPOSE[*]} exec -T app php artisan indexer:index --mode=full; then
  log "indexer:index --mode=full failed; retrying without --mode"
  ${COMPOSE[*]} exec -T app php artisan indexer:index || true
fi

log "clearing caches so new catalog rows are visible"
${COMPOSE[*]} exec -T app php artisan optimize:clear

log "done: dataset loaded"
