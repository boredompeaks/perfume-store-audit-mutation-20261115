# Cartwright adapter

Cartwright `0.1.0` (main `d358d0fe`) for the commerce-bench vendor-neutral
benchmark.

- **Pinned version:** `0.1.0` (`VERSION` in the Cartwright checkout)
- **Pinned commit:** `d358d0fe7e860354b1315cc2101347850bd7f63a`
- **Version source:** the Cartwright repository itself (`VERSION`,
  `backend/VERSION`, `CHANGELOG.md`, annotated `vX.Y.Z` tags). The adapter
  records the version and commit in `adapter.js`, `capabilities.json` and
  `compose.yml`; the runner should record the image digest at integration time.
- **API:** Django REST Framework over HTTP, v1 `/api/v1/{store,account,admin,webhooks}/`
  with legacy `/api/` aliases
- **Contract:** `commerce-bench/1` (see `docs/ADAPTER-CONTRACT.md`)

## Stack topology

```
bench-cartwright cgroup (2 vCPU, 4 GiB, no swap)
├── backend   cartwright-backend:bench   gunicorn (3 workers x 4 threads, oob)
├── worker    same image                celery worker
├── beat      same image                celery beat
├── db        postgres:17-alpine        authoritative database
└── redis     redis:8-alpine            cache + celery broker
```

`migrate` is a one-shot service that exits before a measured run. The runner
overlays the shared nginx edge proxy (`:8080`) inside the same cgroup; the
backend only publishes its application port.

Memory budget from `compose.yml`: 1408 + 768 + 320 + 1024 + 256 = **3776 MiB**
inside the 4 GiB parent, with `memswap_limit == mem_limit` so the stack cannot
swap. The parent cgroup, not the per-container limits, is the fairness boundary.

## Deploy

Prerequisites: Docker + Compose, Node >= 20, and a fresh Cartwright checkout
(default `../../../cartwright`, override with `CARTWRIGHT_SOURCE_DIR`).

```bash
cd adapters/cartwright
cp .env.example .env          # fill placeholders locally; never commit .env

# The runner creates and limits the parent cgroup referenced by cgroup_parent
# (bench-cartwright: 2 vCPU, 4 GiB, no swap; see docs/RUNNER.md) first.

docker compose up -d --build
curl -fsS http://127.0.0.1:8000/api/v1/store/config/   # readiness before seeding
# after fixtures/seed.sh:
curl -fsS http://127.0.0.1:8000/health/
```

`DJANGO_ENV=local`, `SECURE_SSL_REDIRECT=false` and non-Secure cookies are the
plain-HTTP local posture. The stack refuses to boot without
`DJANGO_SECRET_KEY`, `TOTP_ENCRYPTION_KEY`, `POSTGRES_PASSWORD` and
`CSRF_TRUSTED_ORIGINS`, exactly as the platform's own guards require.

## Seed, snapshot, reset

```bash
fixtures/seed.sh       # migrate + bulk ORM dataset load through manage.py shell
fixtures/snapshot.sh   # PostgreSQL custom dump + media archive + checksums
fixtures/reset.sh      # restore snapshot and flush Redis between runs
```

`seed.sh` is idempotent on the benchmark marker set (`bench-` prefixes):
an existing dataset is skipped; `BENCH_FORCE_SEED=1 fixtures/seed.sh` deletes
and recreates it. The seed runs entirely through the ORM in `fixtures/seed.py`
(no management command is added to the Cartwright checkout).

Keep `DJANGO_SECRET_KEY` and `TOTP_ENCRYPTION_KEY` stable across
seed/snapshot/reset: the snapshot contains rows encrypted with them (the
seeded staff TOTP device), and a changed key makes those rows unreadable.

`reset.sh` restores `fixtures/.snapshot/cartwright.dump` into the pinned
PostgreSQL container and `media.tgz` into the media volume, then flushes Redis.
It stops backend/worker/beat during the restore by default
(`BENCH_STOP_SERVICES=0` disables that). The deadlock counter in
`pg_stat_database` is **not** reset by a restore; record a baseline or restart
the database when per-run deadlock counts matter.

## Adapter CLI

```bash
node adapter.js ping          # init: probe health, store config, catalogue
node adapter.js capabilities  # print capabilities.json
node adapter.js seed          # wrapper for fixtures/seed.sh
node adapter.js snapshot      # wrapper for fixtures/snapshot.sh
node adapter.js reset         # wrapper for fixtures/reset.sh
node adapter.js invariants    # run invariants.sql
```

The module exports the contract operations both flat and under `operations`:
`init, seed, reset, login, logout, catalogList, productDetail, search, cartAdd,
cartUpdate, cartRemove, couponApply, checkout, pay, orderRead, adminRead,
adminMutate, invariants`, plus `register, forgotPassword, refresh, snapshot`.

Every HTTP call is tagged `{platform, family, operation, route, step}` through
`ctx.tag()` / `ctx.tags.add()` and the `x-commerce-bench-tags` header
(base64url JSON). `ctx.family` overrides the workload family (for example
`checkout_hot`), while setup traffic keeps `family: setup`.

## API mapping

| Benchmark op | Cartwright route(s) |
|---|---|
| `login` (customer) | `POST /api/v1/account/storefront/login/` |
| `login` (staff) | `POST /api/v1/account/login/` (+ TOTP) |
| `refresh` | `POST /api/v1/account/token/refresh/` |
| `logout` | `POST /api/v1/account/logout/` |
| `register` | `POST /api/v1/account/register/` |
| `forgotPassword` | `POST /api/v1/account/password-reset/` |
| `catalogList` | `GET /api/v1/store/products/?page=N` |
| `productDetail` | `GET /api/v1/store/products/{slug}/` |
| `search` | `GET /api/v1/store/products/?search=` |
| `cartAdd` | `GET/POST /api/v1/store/cart/` |
| `cartUpdate` | `PATCH /api/v1/store/cart/{item_id}/` |
| `cartRemove` | `DELETE /api/v1/store/cart/{item_id}/` |
| `couponApply` | `POST /api/v1/store/cart/coupon/` |
| `checkout` | `GET /api/v1/account/addresses/`, `POST /api/v1/store/orders/checkout/` |
| `pay` | `POST /api/v1/store/orders/payment/`, `POST /api/v1/store/orders/payment/verify/` |
| `orderRead` | `GET /api/v1/store/orders/{order_id}/` or `GET /api/v1/store/orders/guest/{order_number}/` |
| `adminRead` | `/api/v1/admin/{dashboard,audit-log,health,orders/}` |
| `adminMutate` | `/api/v1/admin/orders/{id}/{fulfill,cancel,refund}/`, `/api/v1/admin/inventory/adjustments/`, product create/update/delete |

Set `CARTWRIGHT_API_MOUNT=legacy` to use the `/api/...` aliases instead of
`/api/v1/...`; both mount families are the same urlconf objects on main.

`productId` may be a slug (`bench-product-00001`) or a numeric benchmark index
(`1`). The adapter resolves both to the numeric product id and its first active
variant before cart operations.

## Authentication

- **Customers:** `storefront/login/` returns a JWT access token and sets the
  HttpOnly `refresh_token` cookie. The session cookie carries the cart.
- **Staff:** `login/` is the MFA-aware door; the adapter generates RFC 6238
  TOTP codes from `CARTWRIGHT_STAFF_TOTP_SECRET` (the seeded staff device).
- **CSRF:** guest/session mutations replay `csrftoken` as `X-CSRFToken`; Bearer
  requests short-circuit the session CSRF gate. The adapter keeps a per-session
  cookie jar.
- **Refresh/logout:** the refresh token is read from the cookie jar; refresh
  rotates it and logout blacklists it. With `DEBUG=false` over plain HTTP the
  refresh cookie is marked `Secure`; the adapter's cookie jar (a scripted
  client, not a browser) replays it anyway. A browser on plain HTTP would not.
- **Throttles stay on** at the vendor defaults (`auth` 10/min, `cart` 60/min,
  `payment` 10/min, `checkout_guest` 60/min, ...). A 429 is raised as an
  expected negative (`ThrottledError`), never hidden or retried in a loop.

Known limitation: the TOTP replay watermark is per user. Concurrent staff
logins sharing one staff identity can collide inside a 30 s step; provision one
staff identity per concurrent admin VU or pass pre-minted `user.access` tokens.

## Local fake payment provider

`fixtures/bench_fake_payment.py` is mounted read-only at
`/opt/bench/bench_fake_payment.py` and selected with
`PAYMENT_PROVIDER_ADAPTER=bench_fake_payment.UATFakePaymentAdapter`. This uses
Cartwright's documented provider seam (INTEGRATION.md: "plug in a payment
provider"), not a code patch. It is deterministic, makes no network calls and
uses a **public fixture HMAC constant** mirrored in `adapter.js`. It must never
be selected outside the benchmark.

`pay()` mints the intent, derives the fake payment id/signature, and calls the
real `payment/verify/` path, so signature binding, provider fetch, order
ownership, stock commit and coupon capture are the platform's own code. COD
orders need no payment and return `{captured:false, reason:"cash_on_delivery"}`.

## Dataset mapping

`fixtures/seed.py` loads `dataset.yaml` logically:

| dataset.yaml | Cartwright representation |
|---|---|
| 20 categories, 3-level tree | `Product.category` string (`Bench Category NN`); there is no Category model |
| 10,000 products | `Product` rows `bench-product-00001..10000` |
| 2 variants per product | `ProductVariant` rows `Small`/`Large` |
| cold/hot stock | 1,000,000 per cold variant, 100,000 per hot variant (first 100 products) |
| product images | one shared canonical `products/bench-product.png` referenced by every product |
| 5,000 customers, 2 addresses | `auth_user` `bench-customer-NNNNN` + `Address` rows |
| 5 coupons | `BENCH-ONCE`, `BENCH-PCT10`, `BENCH-FIXED100`, `BENCH-EXPIRED-1/2` |
| 5,000 historical orders | delivered/captured `Order` rows with items and `PaymentEvent`s |
| 3 shipping methods | `bench-standard`, `bench-express`, `bench-economy` + national rates |
| 2 tax classes/rates | **N/A**: Cartwright has no tax model |

Customer and staff credentials are fixtures read from the environment and
never printed by the adapter. Every identity uses `example.invalid`.

## Invariants

`invariants.sql` returns `metric|value` rows mapped to the verdict schema:

| Metric | Probe |
|---|---|
| `negative_stock` | product/variant stock or ledger `stock_after` below zero |
| `oversold_orders` | distinct orders whose live holds exceed remaining stock |
| `duplicate_captures` | surplus applied capture events per order and per gateway payment id |
| `coupon_reuse` | non-cancelled redemptions beyond a coupon's usage limit |
| `deadlocks` | `pg_stat_database.deadlocks` for the benchmark database |

The adapter runs the file through `ctx.sql()` when the harness provides it,
otherwise a host `psql` using `CARTWRIGHT_DATABASE_URL`, otherwise
`docker compose exec db psql` (no host client needed).

## Known gaps and blockers

1. **Nothing was executed.** Per the authoring-only phase, no docker, compose,
   build, stack start or load was run. The compose file, fixture scripts, fake
   provider and seed script must be validated at integration on the pinned
   commit.
2. **Tax classes** cannot be represented (no tax model). Declared `N/A`.
3. **Category tree** is a flat string column. Declared in `capabilities.json`.
4. **`register`** creates an inactive account and the verification mail is
   asynchronous; `forgotPassword` cannot read its token in-band. Both are
   `partial`.
5. **Staff TOTP concurrency** (per-user replay watermark) as described above.
6. **Admin coverage** is the order-centric staff API plus catalogue writes;
   coupon/shipping writes are Django-admin only.
7. **Search** is PostgreSQL trigram matching, not a dedicated search engine.
8. **Media** is served by Django/WhiteNoise or the runner's nginx, not a CDN.

## Security

- `.env`, `fixtures/.snapshot` and generated state are gitignored and never
  committed.
- The fake payment key is a public fixture constant, not a credential.
- No real email, payment, carrier or webhook integration is configured; the
  email backend is local and the payment provider is the fake.
- All fixture identities are synthetic (`example.invalid`).

## Handle manifest

`fixtures/seed.sh` writes `fixtures/handles.json` (mode 0600) from the seed.
Canonical `bench-product-00001` maps to Cartwright's 1-based
`bench-product-00001` slug; the single-use coupon is `BENCH-ONCE` (percentage:
`BENCH-PCT10`). Order, address and shipping handles are the seeded row id/code.
