# Bagisto adapter

Vendor-neutral benchmark adapter for [Bagisto](https://bagisto.com) - Laravel 13,
PHP 8.4, MySQL/MariaDB, Redis.

## Verified version

| Item | Value |
|---|---|
| Current stable release | **v2.5.2** (published 2026-11-18) |
| Version source | https://github.com/bagisto/bagisto/releases/tag/v2.5.2 |
| Release index checked | https://api.github.com/repos/bagisto/bagisto/releases |
| Runtime image | `webkul/bagisto:2.5.2-nginx-mysql` |
| Image manifest digest | `sha256:67bd718980a590ee0acee504740fda32ec0bc794588288f975d68959c3e4bff1` |
| Image tag metadata | https://hub.docker.com/v2/repositories/webkul/bagisto/tags/2.5.2-nginx-mysql |
| Documentation | https://devdocs.bagisto.com / Context7 `/bagisto/bagisto-docs` |

The image is pinned by tag **and** manifest digest in `compose.yml`. If the digest is
unavailable in a registry mirror at integration time, the tag is still exact; do not
substitute `latest`.

## Stack

`compose.yml` runs:

- `app` - the production image: nginx + PHP-FPM 8.4, Supervisor-managed queue worker
  (`default,broadcastable`) and the Laravel scheduler. The bundled database is
  disabled by `DB_HOST=mysql` (see `docker/production/shared/entrypoint.sh` upstream).
- `mysql` - MySQL 8.0.36, pinned by digest.
- `redis` - Redis 7.2.4-alpine, pinned by digest; cache/session/queue in the tuned
  profile.

All three services declare `cgroup_parent: bench-bagisto`, so the whole stack is
accounted inside the runner's 2 vCPU / 4 GiB / no-swap parent cgroup. Per-service
`mem_limit` values total 3584 MiB, leaving 512 MiB of headroom in the 4 GiB budget.

The queue worker is inside the `app` container (the production image always runs
one). There is no separate worker container; that keeps a single worker consuming
the queue instead of two.

## Deploy

```bash
cp .env.example .env
# fill APP_KEY, MYSQL_PASSWORD, MYSQL_ROOT_PASSWORD, BENCH_* passwords
docker compose -f compose.yml up -d
docker compose -f compose.yml ps          # wait for app/mysql/redis healthy
```

The runner creates the parent cgroup first (`docs/RUNNER.md`).

## Seed / snapshot / reset

```bash
./fixtures/seed.sh       # migrate (no-op on the pre-installed image), seed, index, clear cache
./fixtures/snapshot.sh   # mysqldump + media tar + MANIFEST
./fixtures/reset.sh      # restore the snapshot between repetitions
```

`fixtures/seed.sh` runs `Database\Seeders\BenchDatasetSeeder` (mounted read-only
from this directory) and then the product indexer. The seeder is idempotent: every
row it creates is namespaced (`BENCH-`, `bench-`) and deleted before re-insertion.
If the image's autoloader is authoritative, run
`php artisan db:seed` after `composer dump-autoload`; `seed.sh` attempts the dump
first when composer is present.

## Dataset mapping

`dataset.yaml` is logical; Bagisto's physical schema differs:

| Canonical | Bagisto |
|---|---|
| 20 categories, 3 levels | nested-set `categories` + `category_translations` |
| 10,000 products x 2 variants | 10,000 **configurable** parents (`BENCH-P#####`) with 2 simple child variants each (`...-S`, `...-M`); children share `parent_id` and `product_number=BENCH-G#####` |
| 100 hot products | groups 0-99, 100,000 stock per child variant |
| 5,000 customers, 2 addresses | `customers` + `addresses` (`address_type=customer`) |
| 5 coupons | 5 `cart_rules` + `cart_rule_coupons`: single-use, 10%, fixed 5, 2 expired |
| 5,000 historical orders | `orders`, `order_items`, `order_payment`, `addresses(order)` |
| stock | `product_inventories` per inventory source |

The variant mapping is the main semantic difference: in Bagisto a "variant" is a
child product of a configurable parent. The seeder now uses that native model:
one configurable parent per logical product (the catalog entry) and two simple
child variants (the sellable SKUs). Children keep `visible_individually=0` so the
catalog still exposes 10,000 logical products, not 30,000 rows. The handle
manifest points at the first child variant (`BENCH-P00000-S`) so cart/checkout
continue to address a concrete sellable SKU.

Payment uses the offline `cashondelivery` provider. Checkout selects the payment
method **and places the order** (the same point in the flow as the other
platforms); `pay` verifies the existing order and reports an explicit N/A for
capture (`offline_cash_on_delivery`). No external gateway is contacted.

## API surfaces used

- Storefront (core Shop API): `/api/products`, `/api/categories`,
  `/api/customer/login`, `/api/customer/addresses`,
  `/api/checkout/cart`, `/api/checkout/cart/coupon`,
  `/api/checkout/onepage/{addresses,shipping-methods,payment-methods,orders}`.
  Session cookie auth. No `X-STOREFRONT-KEY` is required by core; the adapter
  sends one only if the harness supplies it.
- Admin: no REST API in core. The adapter logs in at `/admin/login` (CSRF form),
  reads datagrid JSON with `X-Requested-With: XMLHttpRequest`, and mutates through
  the admin web routes (`order.cancel`, `order.comment`, `invoice.create`,
  `shipment.create`, `refund.create`).

`/api/admin/*` and `/api/shop/*` documented on devdocs belong to the separate
Bagisto API Platform package, which is **not** part of the pinned core image.

## Adapter contract notes

`adapter.js` is CommonJS (`module.exports`) and works in k6 or Node 18+.
`ctx` may provide:

- `baseUrl` (required), `adminPath`/`adminUrl`, `version`, `userAgent`;
- `http` - fetch-compatible client (falls back to global `fetch`);
- `onRequest(tags)` - harness hook; every request also passes `tags` to `ctx.http`;
- `address` - fallback checkout address;
- `paymentMethod` - defaults to `cashondelivery`;
- `runFixture(name)` / `fixtures.seed()` - needed by `seed`/`reset`;
- `db.query(sql)` - read-only MySQL access, needed by `invariants`.

Sessions are plain objects containing a `CookieJar`, `kind` (`customer`, `guest`,
`admin`) and, for admin, a CSRF token. Credentials always come from the caller.

## Capability gaps (declared N/A / partial)

- **Admin REST** - N/A; core has none. Admin operations use the web session.
- **productDetail with a bare numeric id** - N/A; core has no
  `GET /api/products/{id}`. Pass `{productId, sku}` or `{productId, urlKey}`.
- **orderRead** - partial; no storefront order REST. Reads the customer datagrid
  JSON, then falls back to HTML parsing.
- **logout / refresh / register / forgotPassword** - partial; core exposes only web
  (CSRF) routes. `logout` calls them best-effort.
- **pay** - partial; offline `cashondelivery` only (no external capture), and the
  order id is recovered from the customer datagrid after placement.
- **invariants** - partial; requires `ctx.db.query`.
- **seed/reset** - partial; shell fixtures need `ctx.runFixture`.

See `capabilities.json` for the per-operation status.

## Correctness invariants

`invariants.sql` uses `product_inventories`, `order_transactions`,
`cart_rule_coupons`/`cart_rule_coupon_usage`, `cart_items`, and the adapter-owned
`bench_baseline_stock` table (created at seed time; measurement instrumentation
only). It emits `negative_stock`, `oversold_orders`, `duplicate_captures`,
`coupon_reuse`, `deadlocks`, and `duplicate_cart_lines`.

## Known limitations / blockers

- The seeder and shell fixtures are **authored but not executed** in this phase
  (author-only constraint). They follow Bagisto v2.5.2 schemas read from the pinned
  source tree, but must be validated on first integration.
- The production image's Supervisor starts a queue worker and scheduler in the
  same container as nginx/PHP-FPM; their CPU counts against the stack cgroup.
- Customer login requires `is_verified = 1`; seeded customers set it.
- COD must be active; the seeder writes
  `sales.payment_methods.cashondelivery.active = 1`.
- Seeded US/CA addresses depend on the country/state tables from the base install.

## Handle manifest

`fixtures/seed.sh` writes `fixtures/handles.json` (mode 0600) from the seeder.
Canonical `bench-product-00001` maps to Bagisto group 0, variant S
(`BENCH-P00000-S`); the single-use coupon is `BENCH-SINGLE` (percentage:
`BENCH-PCT10`). The order handle is `BENCH-ORD-000001`, shipping is
`flatrate_flatrate`, and the address is the first seeded customer address id.
