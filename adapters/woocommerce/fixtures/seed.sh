#!/usr/bin/env bash
# Seed the canonical commerce-bench dataset into the WooCommerce stack.
#
# Run on the host from adapters/woocommerce after the stack is up:
#   ./fixtures/seed.sh                 # oob profile
#   BENCH_PROFILE=tuned ./fixtures/seed.sh
#
# Idempotent: a second run is a no-op once the dataset marker exists.
# Requires: docker compose, .env with database/admin/customer secrets.

set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

if [[ -f .env ]]; then
	set -a
	# shellcheck disable=SC1091
	source .env
	set +a
fi

PROFILE="${BENCH_PROFILE:-oob}"
SITE_URL="${BENCH_SITE_URL:-http://127.0.0.1:${BENCH_PORT:-8080}}"
WOOCOMMERCE_VERSION="${WOOCOMMERCE_VERSION:-11.4.1}"
REDIS_CACHE_PLUGIN_VERSION="${REDIS_CACHE_PLUGIN_VERSION:-3.1.1}"

COMPOSE=(docker compose -f compose.yml --profile tools)
if [[ "$PROFILE" == "tuned" ]]; then
	COMPOSE+=(-f compose.tuned.yml --profile tuned)
fi

wp() {
	"${COMPOSE[@]}" run --rm -T cli "$@"
}

echo "==> Waiting for the WordPress entrypoint to create wp-config.php"
ready=0
for _ in $(seq 1 60); do
	if "${COMPOSE[@]}" exec -T web test -f /var/www/html/wp-config.php >/dev/null 2>&1; then
		ready=1
		break
	fi
	sleep 5
done
if [[ "$ready" != "1" ]]; then
	echo "web did not become ready (wp-config.php missing)" >&2
	exit 1
fi

echo "==> Core install (if needed)"
if ! wp core is-installed >/dev/null 2>&1; then
	wp core install \
		--url="$SITE_URL" \
		--title="Commerce Bench WooCommerce" \
		--admin_user="${WOO_ADMIN_USER:-benchadmin}" \
		--admin_password="${WOO_ADMIN_PASSWORD:?set WOO_ADMIN_PASSWORD}" \
		--admin_email="${WOO_ADMIN_EMAIL:-benchadmin@example.invalid}" \
		--skip-email
fi

wp option update home "$SITE_URL" >/dev/null
wp option update siteurl "$SITE_URL" >/dev/null

echo "==> Pinned plugins"
if ! wp plugin is-installed woocommerce >/dev/null 2>&1; then
	wp plugin install woocommerce --version="$WOOCOMMERCE_VERSION" --activate
else
	wp plugin activate woocommerce >/dev/null
fi
if ! wp plugin is-installed redis-cache >/dev/null 2>&1; then
	wp plugin install redis-cache --version="$REDIS_CACHE_PLUGIN_VERSION" --activate
else
	wp plugin activate redis-cache >/dev/null
fi

echo "==> Permalinks, HPOS and WooCommerce database"
wp rewrite structure '/%postname%/' --hard >/dev/null
wp option update woocommerce_feature_custom_order_tables_enabled yes >/dev/null
wp option update woocommerce_custom_orders_table_enabled yes >/dev/null
wp option update woocommerce_custom_orders_table_data_sync_enabled no >/dev/null
# Guarded: these subcommands exist only in recent WooCommerce versions.
wp wc hpos enable >/dev/null 2>&1 || true
wp wc update >/dev/null 2>&1 || true

echo "==> Profile configuration (${PROFILE})"
if [[ "$PROFILE" == "tuned" ]]; then
	wp config set DISABLE_WP_CRON true --raw >/dev/null
	wp config set WP_MEMORY_LIMIT 512M >/dev/null
	wp redis enable >/dev/null
else
	wp config set DISABLE_WP_CRON false --raw >/dev/null
	wp config set WP_MEMORY_LIMIT 256M >/dev/null
	wp redis disable >/dev/null 2>&1 || true
fi

echo "==> Mail suppression probe"
wp eval-file /bench/fixtures/mail-probe.php

echo "==> Dataset (WP-CLI eval-file)"
seed_log="$(mktemp)"
trap 'rm -f "$seed_log"' EXIT
wp eval-file /bench/fixtures/seed.php | tee "$seed_log"

handles_line="$(grep -o 'BENCH_HANDLES=.*' "$seed_log" | tail -1 || true)"
if [[ -z "$handles_line" ]]; then
	echo "seed.php did not emit BENCH_HANDLES; no handle manifest written" >&2
else
	umask 077
	printf '%s\n' "${handles_line#BENCH_HANDLES=}" > fixtures/handles.json
	chmod 600 fixtures/handles.json
	echo "==> Wrote fixtures/handles.json (mode 600)"
fi

echo "==> REST API consumer key"
wp eval-file /bench/fixtures/create-api-key.php

echo "==> Flushing caches"
wp cache flush >/dev/null 2>&1 || true
wp transient delete --all >/dev/null 2>&1 || true
"${COMPOSE[@]}" exec -T web chown -R www-data:www-data /var/www/html/wp-content/uploads

echo "==> Seed complete (${PROFILE})."
echo "    Manifest: wp-content/uploads/bench/manifest.json"
