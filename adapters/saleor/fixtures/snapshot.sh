#!/usr/bin/env bash
# Freeze the seeded state: PostgreSQL custom-format dump + media tarball.
#
# Redis is deliberately not snapshotted: it only holds disposable cache data,
# and reset.sh flushes it. The snapshot is written to SALEOR_SNAPSHOT_DIR
# (default fixtures/.snapshot) and is not committed.
SCRIPT_NAME=snapshot
# shellcheck source=./common.sh
. "$(dirname "${BASH_SOURCE[0]}")/common.sh"

require_cmd pg_dump
require_cmd tar
require_cmd sha256sum
load_db_env

SNAPSHOT="$(snapshot_dir)"
MEDIA="$(media_dir)"
mkdir -p "$SNAPSHOT"

log "dumping database to $SNAPSHOT/saleor.dump"
pg_dump \
  --format=custom --no-owner --no-privileges \
  --file "$SNAPSHOT/saleor.dump" "$PGDATABASE"

if [ -d "$MEDIA" ]; then
  log "archiving media from $MEDIA"
  tar -czf "$SNAPSHOT/media.tgz" -C "$MEDIA" .
else
  log "media directory $MEDIA does not exist; writing an empty archive"
  tar -czf "$SNAPSHOT/media.tgz" -C "$SNAPSHOT" --files-from /dev/null
fi

log "writing checksums"
(
  cd "$SNAPSHOT"
  sha256sum saleor.dump media.tgz > SHA256SUMS
)

log "snapshot complete: $SNAPSHOT"
