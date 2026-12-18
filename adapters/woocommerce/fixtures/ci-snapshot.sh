#!/usr/bin/env bash
# CI snapshot: MySQL + uploads archive plus a manifest of versions, row counts
# and sha256 checksums. Seed-only; it never runs a benchmark.
#
#   SNAPSHOT_DIR=fixtures/.snapshot-ci ./fixtures/ci-snapshot.sh
#
# The snapshot contains synthetic data and password hashes. Treat it as
# disposable: it is uploaded with a 1-day retention and is never committed.

set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

if [[ -f .env ]]; then
	set -a
	# shellcheck disable=SC1091
	source .env
	set +a
fi

SNAP_DIR="${SNAPSHOT_DIR:-fixtures/.snapshot-ci}"
export SNAPSHOT_DIR="$SNAP_DIR"
COMPOSE=(docker compose -f compose.yml --profile tools)

./fixtures/snapshot.sh

{
	echo "git_commit=${GITHUB_SHA:-unknown}"
	echo "git_ref=${GITHUB_REF_NAME:-unknown}"
	echo "workflow_run_id=${GITHUB_RUN_ID:-unknown}"
	echo "dataset_file=dataset.yaml"
	echo "canonical_media=media/bench-product.png"
	echo "canonical_media_sha256=$(sha256sum ../../media/bench-product.png | awk '{print $1}')"
	echo "db_archive_bytes=$(stat -c %s "$SNAP_DIR/db.sql.gz")"
	echo "wp_content_archive_bytes=$(stat -c %s "$SNAP_DIR/wp-content.tar.gz")"
	echo "uploads_files=$(tar -tzf "$SNAP_DIR/wp-content.tar.gz" | awk '/^uploads\// && !/\/$/ { n++ } END { print n + 0 }')"
	echo "# versions and row counts"
	"${COMPOSE[@]}" run --rm -T cli eval-file /bench/fixtures/counts.php
} >> "$SNAP_DIR/manifest.txt"

chmod 700 "$SNAP_DIR"
find "$SNAP_DIR" -type f -exec chmod 600 {} +

echo "==> CI snapshot complete: $SNAP_DIR"
