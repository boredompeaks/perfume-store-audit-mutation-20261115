#!/usr/bin/env bash
# Snapshot the seeded database + uploaded media for repeatable resets.
# Run with no load and after seed.sh has completed.
set -euo pipefail

ADAPTER_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ADAPTER_DIR"
# The snapshot contains the publishable key and a full DB dump.
umask 077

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
mkdir -p "$SNAP_DIR"

if ! docker compose ps --status running --services | grep -qx 'postgres'; then
  echo "snapshot.sh: postgres is not running" >&2
  exit 2
fi

echo "== dumping database =="
docker compose exec -T postgres pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc > "$SNAP_DIR/db.dump"

echo "== archiving uploads =="
docker compose exec -T medusa-api tar -C /app/static -cf - . > "$SNAP_DIR/uploads.tar"

echo "== recording metadata =="
{
  echo "seed_id=$BENCH_SEED_ID"
  echo "created_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "medusa_version=${MEDUSA_VERSION:-2.24.3}"
} > "$SNAP_DIR/manifest.env"
docker compose exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc \
  "SELECT token FROM api_key WHERE title = 'Bench Storefront' LIMIT 1" | tr -d '[:space:]' > "$SNAP_DIR/publishable_key"

( cd "$SNAP_DIR" && sha256sum db.dump uploads.tar publishable_key > SHA256SUMS )

echo "snapshot written to $SNAP_DIR"
ls -lh "$SNAP_DIR"
