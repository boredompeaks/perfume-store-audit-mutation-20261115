#!/usr/bin/env bash
# Restore the seeded snapshot. Falls back to an idempotent re-seed when no
# snapshot exists yet.
set -euo pipefail

ADAPTER_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ADAPTER_DIR"

if [[ -f .env ]]; then
  set -a
  # shellcheck disable=SC1091
  . ./.env
  set +a
fi

: "${POSTGRES_USER:=medusa}"
: "${POSTGRES_DB:=medusa}"
: "${BENCH_SEED_ID:=bench-v1}"

SNAP_DIR="$ADAPTER_DIR/fixtures/.snapshots/$BENCH_SEED_ID"

if [[ ! -f "$SNAP_DIR/db.dump" ]]; then
  echo "reset.sh: no snapshot at $SNAP_DIR; running an idempotent seed instead" >&2
  FORCE_SEED="${FORCE_SEED:-0}" "$ADAPTER_DIR/fixtures/seed.sh"
  exit 0
fi

if ! docker compose ps --status running --services | grep -qx 'postgres'; then
  echo "reset.sh: postgres is not running" >&2
  exit 2
fi

echo "== terminating connections =="
docker compose exec -T postgres psql -U "$POSTGRES_USER" -d postgres -v ON_ERROR_STOP=1 -c \
  "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${POSTGRES_DB}' AND pid <> pg_backend_pid()" >/dev/null

echo "== recreating database =="
docker compose exec -T postgres dropdb -U "$POSTGRES_USER" --if-exists "$POSTGRES_DB"
docker compose exec -T postgres createdb -U "$POSTGRES_USER" "$POSTGRES_DB"

echo "== restoring dump =="
docker compose exec -T postgres pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --clean --if-exists --no-owner < "$SNAP_DIR/db.dump"

# pg_dump does not carry planner statistics, so a restored database starts with
# none and the planner can pick pathological nested-loop plans until
# autovacuum gets around to analyzing it (minutes later, non-deterministically).
# Analyze deterministically before any measured run.
echo "== analyzing restored database =="
docker compose exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -c "ANALYZE" >/dev/null

echo "== flushing redis =="
docker compose exec -T redis redis-cli FLUSHALL >/dev/null

echo "== restoring uploads =="
docker compose exec -T medusa-api tar -C /app/static -xf - < "$SNAP_DIR/uploads.tar"

echo "reset complete from $SNAP_DIR"
