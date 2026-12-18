#!/usr/bin/env bash
# Restore the seeded snapshot between benchmark runs.
#
# Run on the host from adapters/woocommerce:
#   ./fixtures/reset.sh
#
# Restores MySQL and wp-content, then flushes the Redis object cache.
# mu-plugins are bind-mounted read-only and are therefore not restored.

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

if [[ ! -f "$SNAP_DIR/db.sql.gz" || ! -f "$SNAP_DIR/wp-content.tar.gz" ]]; then
	echo "missing snapshot in $SNAP_DIR; run fixtures/snapshot.sh first" >&2
	exit 1
fi

echo "==> Restoring MySQL"
gunzip -c "$SNAP_DIR/db.sql.gz" | "${COMPOSE[@]}" exec -T db sh -c \
	'exec mysql -uroot -p"$MYSQL_ROOT_PASSWORD" "$MYSQL_DATABASE"'

echo "==> Restoring wp-content"
"${COMPOSE[@]}" exec -T web sh -c \
	'rm -rf /var/www/html/wp-content/uploads /var/www/html/wp-content/object-cache.php'
"${COMPOSE[@]}" exec -T web sh -c \
	'tar -C /var/www/html/wp-content -xzf -' < "$SNAP_DIR/wp-content.tar.gz"
"${COMPOSE[@]}" exec -T web sh -c \
	'chown -R www-data:www-data /var/www/html/wp-content/uploads'

echo "==> Flushing caches"
"${COMPOSE[@]}" exec -T redis redis-cli FLUSHALL >/dev/null
docker compose -f compose.yml --profile tools run --rm -T cli cache flush >/dev/null 2>&1 || true

echo "==> Reset complete"
