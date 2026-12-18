# WooCommerce adapter

Vendor-neutral commerce-bench adapter for **WooCommerce 11.4.1 on
WordPress 7.2** (PHP 8.3, MySQL 8.4.13, Redis 7.4.12).

Status: **authored, not executed.** This package was written in the
authoring phase. No container was built or started and no load was sent.

## Files

```
adapter.js               contract operations (Store API + REST v3)
capabilities.json        supported / partial / N/A per operation
compose.yml              oob stack, all services in cgroup bench-woocommerce
compose.tuned.yml        tuned overlay
Dockerfile               WordPress image + Redis extension + OPcache
.env.example             configuration names (no secrets)
fixtures/
  seed.sh                core install, pinned plugins, HPOS, profile, seed
  seed.php               deterministic dataset (WP-CLI eval-file)
  create-api-key.php     upserts the REST consumer key from env
  snapshot.sh            mysqldump + wp-content archive
  reset.sh               restores the snapshot, flushes Redis
  mu-plugins/bench-tools.php   fake gateway, mail/HTTP suppression
  php/                   PHP and OPcache ini files
  apache/                baseline and tuned Apache config
invariants.sql           oversell / negative stock / duplicate capture / coupon reuse
tuning.md                oob vs tuned changes and equal-effort accounting
```

## Verified versions and sources

Checked against the official sources on **2026-12-17**:

| Component | Version | Source |
|---|---|---|
| WordPress | 7.2 | <https://api.wordpress.org/core/version-check/1.7/> |
| WooCommerce | 11.4.1 | <https://api.wordpress.org/plugins/info/1.0/woocommerce.json> |
| MySQL | 8.4.13 (LTS) | <https://hub.docker.com/_/mysql> |
| Redis | 7.4.12 | <https://hub.docker.com/_/redis> |
| WP-CLI | 2.12.0 | <https://hub.docker.com/_/wordpress> (`wordpress:cli-2.12.0-php8.3`) |
| Redis Object Cache | 3.1.1 | <https://api.wordpress.org/plugins/info/1.0/redis-cache.json> |
| PHP Redis extension | 6.2.0 | <https://pecl.php.net/package/redis> |

WooCommerce 11.4.1 requires WordPress 7.1+, PHP 7.4+ (8.0+ recommended)
and MySQL 5.5.5+ or MariaDB 10.1+.

API references used: [Store API](https://developer.woocommerce.com/docs/apis/store-api/),
[REST API v3](https://developer.woocommerce.com/docs/apis/rest-api/),
[WP-CLI](https://developer.wordpress.org/cli/).

Image **tags** are pinned in `compose.yml`. Digests are not hard-coded
because a digest is architecture-specific and this package was authored
without pulling images; resolve and record them in the run manifest at
integration time (`docker compose pull && docker image inspect --format
'{{index .RepoDigests 0}}' <image>`).

## Stack topology

- **web**: Apache + mod_php (the official WordPress image), PHP 8.3.
  Serves `http://127.0.0.1:${BENCH_PORT:-8080}`.
- **db**: MySQL 8.4.13, single instance, persistent volume.
- **redis**: Redis 7.4.12, object cache (enabled only in the tuned profile).
- **cli**: one-shot WP-CLI 2.12.0 (`wordpress:cli` image) for fixtures.
- **cron**: WP-Cron worker, tuned profile only; oob keeps WordPress
  pseudo-cron.
- Every service declares `cgroup_parent: bench-woocommerce`, so the whole
  stack shares the runner's 2 vCPU / 4 GiB / no-swap budget.

WooCommerce Store API authentication: `GET /wp-json/wc/store/v1/cart`
returns `Nonce` and `Cart-Token` response headers. POSTs send `Nonce`
(and `Cart-Token` when present); a cart token can replace the nonce.
The adapter stores both on the session and refreshes them from every
response.

Admin API authentication: HTTP Basic with a WooCommerce consumer
key/secret (`ck_...`/`cs_...`) created in the database from environment
values by `create-api-key.php`. WordPress only accepts this over HTTP when
`WP_ENVIRONMENT_TYPE=local`, which the compose file sets. The WordPress
admin UI login goes through `wp-login.php` (cookie session).

## Deploy

```bash
cp .env.example .env
# fill MYSQL_*, WOO_ADMIN_PASSWORD, BENCH_CUSTOMER_PASSWORD,
# WOO_CONSUMER_KEY, WOO_CONSUMER_SECRET

# Parent cgroup (or the equivalent systemd slice bench-woocommerce.slice)
sudo mkdir -p /sys/fs/cgroup/bench-woocommerce
echo "+cpu +memory +pids" | sudo tee /sys/fs/cgroup/cgroup.subtree_control
echo "200000 100000" | sudo tee /sys/fs/cgroup/bench-woocommerce/cpu.max
echo "4294967296"    | sudo tee /sys/fs/cgroup/bench-woocommerce/memory.max
echo "0"            | sudo tee /sys/fs/cgroup/bench-woocommerce/memory.swap.max

# oob
docker compose -f compose.yml up -d --build

# tuned
docker compose -f compose.yml -f compose.tuned.yml --profile tuned up -d --build
```

Only one platform stack may run at a time, and the k6 generator must stay
outside `bench-woocommerce`.

## Seed, snapshot, reset

```bash
./fixtures/seed.sh          # oob
BENCH_PROFILE=tuned ./fixtures/seed.sh
./fixtures/snapshot.sh      # after a clean seed
./fixtures/reset.sh         # between runs
```

`seed.sh` performs: `wp core install` (if needed), pinned
`wp plugin install woocommerce --version=11.4.1`, pinned Redis Object Cache
3.1.1, permalinks, HPOS enablement, profile settings, then
`wp eval-file /bench/fixtures/seed.php` and `create-api-key.php`.
`seed.php` is idempotent via the `bench_dataset_marker` option: a second
run is a no-op. A partial failed seed must be discarded with a fresh
database volume (WooCommerce SKUs are unique). `BENCH_PRODUCTS`,
`BENCH_CUSTOMERS`, `BENCH_HISTORICAL_ORDERS` and `BENCH_HOT_PRODUCTS` can
shrink the dataset for smoke tests; defaults match `dataset.yaml`.

The seed writes `wp-content/uploads/bench/manifest.json` with hot product
and variation IDs, coupon codes, customer/order ID ranges and 100 sample
addresses for `checkout({addressId})`.

## Adapter API

`adapter.js` is an ESM module exporting every contract operation plus
`refresh`, `register`, `createSession` and `serializeSession`.

`ctx` is supplied by the harness:

```js
{
  baseUrl: "http://127.0.0.1:8080",
  tag(meta),                     // required: {platform, family, operation, route, step}
  fetch,                         // optional, defaults to global fetch
  requestTimeoutMs: 30000,
  admin: { consumerKey, consumerSecret },
  addresses: { "customer-12": { first_name, ... } },
  resolveAddress(addressId, session),   // optional alternative
  customerEmail, orderKey,
  paymentMethod: "bench_fake",
  tablePrefix: "wp_",
  sql(statement),                // required for invariants()
  exec(command, args, options),   // required for seed()/reset()
  fixturesDir, env, profile
}
```

Sessions returned by `login` are JSON-safe handles (cookie jar, Store API
nonce, cart token, order key/email). The adapter performs exactly one HTTP
attempt per step: no hidden retries, which would change offered load.
Errors are typed: `CapabilityGap`, `ExpectedNegative`,
`UnexpectedResponse`, `ConfigurationError` (all extend `AdapterError`).

Invariants require `ctx.sql`; `invariants.sql` uses `{{prefix}}` for the
WordPress table prefix and assumes HPOS custom order tables.

## Capability gaps (declared N/A, not failures)

- `forgotPassword`: no honest implementation while outbound email is
  disabled.
- `register`: WordPress emails the generated password, so registration is
  not usable with mail disabled; the seed provides 5,000 synthetic customers.
- `logout`: server-side logout needs a nonce scraped from
  `wp-admin/profile.php`; if absent, only the client session is cleared.
- `pay`: the fake gateway captures synchronously during checkout. `pay()`
  reads the order first, is idempotent, and can process an unpaid order via
  `POST /wc/store/v1/checkout/:id`. There is no asynchronous provider or
  webhook.
- `invariants`: needs MySQL access; REST cannot count duplicate captures
  or coupon reuse.
- `fuzz`: a harness concern. The adapter exposes tagged routes, not a
  malformed-operation API.
- `refresh` is an adapter extra (renews the Store API nonce without a new
  login).

## Known semantic differences

- **HPOS** (High-Performance Order Storage) is enabled in both profiles.
  Orders live in `wc_orders*` tables, not posts.
- Store API order reads need the order key plus billing email for guests;
  admin REST reads are used otherwise.
- Checkout requires an address object or an `addressId` the runner can
  resolve from `ctx.addresses`.
- Product images: every product has one image, and all platforms seed the
  same canonical `media/bench-product.png` attachment (a physical
  normalization; the logical count is one image per product).
- Historical orders are created with the stock-reduced flag set so they do
  not change current stock.
- All email is suppressed by a mu-plugin, outbound HTTP is blocked, and the
  only payment method is the local `bench_fake` gateway.
- The WP-CLI service runs as root with `--allow-root` because the shared
  WordPress volume is written by the web container.

## Fairness notes

- oob uses vendor defaults; tuned changes are the six documented items in
  `tuning.md`, each with a reason and equal-effort accounting.
- No WooCommerce core code is patched, no dataset shortcut is taken and no
  durability setting is relaxed.
- The whole stack (web, database, cache, worker) is inside one parent
  cgroup; the load generator is not.
- Apache + mod_php is the official WordPress image topology. PHP-FPM/nginx
  was considered, but it would add another pinned image without changing
  the business operations under test. WP-Cron is the native scheduler;
  there is no external queue in either profile (the tuned profile moves
  cron off the request path).

## Handle manifest

`fixtures/seed.sh` writes `fixtures/handles.json` (mode 0600) from `seed.php`.
Canonical `bench-product-00001` maps to WooCommerce's first product (1-based,
SKU `BENCH-000001`); the single-use coupon is `bench-single` (percentage:
`bench-percent`). The address handle is the sample-address key exported with its
address object, shipping is the `flat_rate` method, and the order handle is the
first historical order id.
