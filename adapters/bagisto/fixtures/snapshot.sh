#!/usr/bin/env bash
# Dump the seeded Bagisto state (MySQL + product media) for repeatable resets.
# Run once after fixtures/seed.sh on a quiesced stack.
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
mkdir -p "$SNAPSHOT_DIR"

COMPOSE=(docker compose -f compose.yml)
log() { printf '[snapshot] %s\n' "$*"; }

log "putting the storefront in maintenance mode"
${COMPOSE[*]} exec -T app php artisan down --render=errors::503 >/dev/null 2>&1 || true

log "dumping MySQL to $SNAPSHOT_DIR/bagisto.sql"
${COMPOSE[*]} exec -T mysql sh -c \
  'exec mysqldump --single-transaction --quick --routines --triggers --no-tablespaces \
     --default-character-set=utf8mb4 -u"$MYSQL_USER" -p"$MYSQL_PASSWORD" "$MYSQL_DATABASE"' \
  > "$SNAPSHOT_DIR/bagisto.sql"

log "archiving product media"
${COMPOSE[*]} exec -T app tar -cf - -C /var/www/bagisto/storage/app/public . \
  > "$SNAPSHOT_DIR/media.tar"

log "recording versions and checksums"
{
  echo "platform=bagisto"
  echo "version=${BAGISTO_VERSION:-2.5.2}"
  echo "image_tag=${BAGISTO_IMAGE_TAG:-2.5.2-nginx-mysql}"
  echo "image_digest=${BAGISTO_IMAGE_DIGEST:-sha256:67bd718980a590ee0acee504740fda32ec0bc794588288f975d68959c3e4bff1}"
  echo "created_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  sha256sum "$SNAPSHOT_DIR/bagisto.sql" "$SNAPSHOT_DIR/media.tar"
} > "$SNAPSHOT_DIR/MANIFEST"

log "bringing the storefront back"
${COMPOSE[*]} exec -T app php artisan up >/dev/null 2>&1 || true

log "done"
