#!/usr/bin/env bash
# Snapshot the seeded WooCommerce stack so runs reset deterministically.
#
# Run on the host from adapters/woocommerce while the stack is up:
#   ./fixtures/snapshot.sh
#
# Writes fixtures/snapshot/{db.sql.gz,wp-content.tar.gz,manifest.txt}.
# The snapshot contains synthetic data and password hashes; treat it as
# disposable and never commit it.

set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

if [[ -f .env ]]; then
	set -a
	# shellcheck disable=SC1091
	source .env
	set +a
fi

SNAP_DIR="${SNAPSHOT_DIR:-fixtures/snapshot}"
COMPOSE=(docker compose -f compose.yml)
mkdir -p "$SNAP_DIR"

if [[ -z "$("${COMPOSE[@]}" ps -q db)" || -z "$("${COMPOSE[@]}" ps -q web)" ]]; then
	echo "db and web must be running before snapshotting" >&2
	exit 1
fi

echo "==> Dumping MySQL"
"${COMPOSE[@]}" exec -T db sh -c \
	'exec mysqldump --single-transaction --quick --skip-lock-tables --no-tablespaces --routines --triggers --events -uroot -p"$MYSQL_ROOT_PASSWORD" "$MYSQL_DATABASE"' \
	| gzip -1 > "$SNAP_DIR/db.sql.gz"

echo "==> Archiving wp-content (uploads + object-cache drop-in)"
"${COMPOSE[@]}" exec -T web sh -c \
	'cd /var/www/html/wp-content && set -- uploads; [ -f object-cache.php ] && set -- "$@" object-cache.php; tar -czf - "$@"' \
	> "$SNAP_DIR/wp-content.tar.gz"

{
	echo "snapshot_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
	echo "woocommerce_version=${WOOCOMMERCE_VERSION:-11.4.1}"
	echo "wordpress_version=${WORDPRESS_VERSION:-7.2}"
	echo "bench_profile=${BENCH_PROFILE:-oob}"
	echo "db_sha256=$(sha256sum "$SNAP_DIR/db.sql.gz" | awk '{print $1}')"
	echo "wp_content_sha256=$(sha256sum "$SNAP_DIR/wp-content.tar.gz" | awk '{print $1}')"
} > "$SNAP_DIR/manifest.txt"

echo "==> Snapshot written to $SNAP_DIR"
