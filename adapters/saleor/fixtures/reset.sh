#!/usr/bin/env bash
# Restore the seed snapshot: database dump + media archive + Redis flush.
#
# Requires a snapshot produced by fixtures/snapshot.sh and host access to the
# published PostgreSQL/Redis ports (see compose.yml, loopback only).
#
# BENCH_STOP_SERVICES=1 (default) stops api/worker/scheduler while restoring so
# they do not reconnect mid-restore; they are started again afterwards.
SCRIPT_NAME=reset
# shellcheck source=./common.sh
. "$(dirname "${BASH_SOURCE[0]}")/common.sh"

require_cmd psql
require_cmd pg_restore
SNAPSHOT="$(snapshot_dir)"
[ -f "$SNAPSHOT/saleor.dump" ] || die "no snapshot at $SNAPSHOT/saleor.dump - run fixtures/snapshot.sh first"
load_db_env

stopped=0
if [ "${BENCH_STOP_SERVICES:-1}" = "1" ] && command -v docker >/dev/null 2>&1; then
  log "stopping api/worker/scheduler during restore"
  if compose stop api worker scheduler >/dev/null 2>&1; then
    stopped=1
  fi
fi

restore() {
  log "terminating other database sessions"
  psql -X -q -v ON_ERROR_STOP=1 -c \
    "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid();" >/dev/null

  log "restoring database from $SNAPSHOT/saleor.dump"
  pg_restore \
    --clean --if-exists --no-owner --no-privileges --single-transaction \
    --dbname "$PGDATABASE" "$SNAPSHOT/saleor.dump"

  # A restore leaves planner statistics stale; the Medusa smoke showed
  # catastrophic plans without them. Refresh statistics before the next run.
  log "analyzing restored database"
  psql -X -q -v ON_ERROR_STOP=1 -c "ANALYZE;" >/dev/null

  if [ -f "$SNAPSHOT/media.tgz" ]; then
    local media
    media="$(media_dir)"
    log "restoring media to $media"
    mkdir -p "$media"
    # The app containers write media as root, so a host-side delete fails for
    # the unprivileged fixture user. Do both steps in a one-off app container
    # (same image and bind mount), falling back to host tools when Docker is
    # unavailable.
    if command -v docker >/dev/null 2>&1 \
      && compose run --rm --no-deps -T --entrypoint sh api -c 'find /app/media -mindepth 1 -delete' >/dev/null 2>&1; then
      compose run --rm --no-deps -T --entrypoint sh api -c 'tar -xzf - -C /app/media' < "$SNAPSHOT/media.tgz"
    else
      find "$media" -mindepth 1 -delete
      tar -xzf "$SNAPSHOT/media.tgz" -C "$media"
    fi
  fi

  if [ -n "${SALEOR_CACHE_URL:-}" ] && command -v redis-cli >/dev/null 2>&1; then
    log "flushing Redis cache"
    redis-cli -u "$SALEOR_CACHE_URL" FLUSHALL >/dev/null
  fi
}

if [ "$stopped" = "1" ]; then
  trap 'log "starting api/worker/scheduler"; compose start api worker scheduler >/dev/null 2>&1 || true' EXIT
fi
restore

log "reset complete"
