#!/usr/bin/env bash
# Freeze the seeded state: PostgreSQL custom-format dump + media tarball.
#
# Redis is deliberately not snapshotted: it holds disposable cache data and
# the transient Celery queue (the durable notification copy is the database
# outbox), and reset.sh flushes it. The snapshot is written to
# CARTWRIGHT_SNAPSHOT_DIR (default fixtures/.snapshot) and is not committed.
SCRIPT_NAME=snapshot
# shellcheck source=./common.sh
. "$(dirname "${BASH_SOURCE[0]}")/common.sh"

require_var POSTGRES_PASSWORD
require_cmd sha256sum
require_cmd docker

SNAPSHOT="$(snapshot_dir)"
mkdir -p "$SNAPSHOT"

log "dumping database to $SNAPSHOT/cartwright.dump"
compose exec -T db pg_dump \
  -U "${POSTGRES_USER:-cartwright}" \
  -d "${POSTGRES_DB:-cartwright_store}" \
  --format=custom --no-owner --no-privileges \
  > "$SNAPSHOT/cartwright.dump"

log "archiving media from the backend media volume"
compose run --rm --no-deps -T backend \
  tar -czf - -C /app/media . > "$SNAPSHOT/media.tgz"

log "writing checksums"
(
  cd "$SNAPSHOT"
  sha256sum cartwright.dump media.tgz > SHA256SUMS
)

log "snapshot complete: $SNAPSHOT"
