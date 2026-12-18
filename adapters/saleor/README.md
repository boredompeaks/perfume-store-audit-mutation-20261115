# Saleor adapter

Saleor 3.23 stack for the commerce-bench vendor-neutral benchmark.

- **Pinned version:** Saleor `3.23.55`
- **Version source:** <https://github.com/saleor/saleor/releases/tag/3.23.55> (latest stable at authoring time, 2026-12-17)
- **Container image:** `ghcr.io/saleor/saleor:3.23.55@sha256:a2f90b113def5db1ed204ddee93dca4a8cbe2b42a15d80f5f8f729fec6ef90dd` (published by Saleor's `publish-containers.yml` workflow)
- **API:** GraphQL over HTTP at `/graphql/`
- **Contract:** `commerce-bench/1` (see `docs/ADAPTER-CONTRACT.md`)

The Saleor image is pinned by tag and digest
(`ghcr.io/saleor/saleor@sha256:a2f90b113def5db1ed204ddee93dca4a8cbe2b42a15d80f5f8f729fec6ef90dd`),
resolved from `ghcr.io` at integration time. PostgreSQL and Redis are pinned by
tag **and** digest in `compose.yml`.

## Stack topology

```
bench-saleor cgroup (2 vCPU, 4 GiB, no swap)
├── api        ghcr.io/saleor/saleor:3.23.55   uvicorn, 2 workers (vendor default)
├── worker     same image                     celery worker
├── scheduler  same image                     celery beat (required by Saleor)
├── db         postgres:15.20-alpine
└── redis      redis:7.4.12-alpine            cache + celery broker
```

No search service is required: Saleor 3.23 performs product search with
PostgreSQL full-text search. The optional Algolia Search App is not deployed.

Memory budget (from `compose.yml`): 1408 + 768 + 320 + 1024 + 256 = **3776 MiB**
inside the 4 GiB cgroup, with `memswap_limit == mem_limit` so the stack cannot
swap. The parent cgroup, not per-container limits, is the fairness boundary.

## Deploy

Prerequisites: Docker + Compose, Node >= 20, `psql`/`pg_dump`/`pg_restore` and
`redis-cli` on the adapter host (for fixtures and invariants).

```bash
cd adapters/saleor
cp .env.example .env          # fill secrets locally; never commit .env

# The runner creates and limits the parent cgroup referenced by cgroup_parent
# (bench-saleor: 2 vCPU, 4 GiB, no swap; see docs/RUNNER.md) before deploy.

docker compose up -d db redis
docker compose run --rm api python3 manage.py migrate
docker compose up -d
```

The API listens on `SALEOR_API_PORT` (default 8000). PostgreSQL and Redis are
published on loopback only for fixtures and invariant probes; the load
generator talks to the API port.

## Seed, snapshot, reset

```bash
# If the run uses the tuned override, export the same compose invocation:
#   export COMPOSE="docker compose -f compose.yml -f compose.tuned.yml"
fixtures/seed.sh       # migrate, ensure admin, seed dataset, set customer passwords
fixtures/snapshot.sh   # freeze DB dump + media tarball + checksums
fixtures/reset.sh      # restore snapshot and flush Redis between runs
```

`seed.sh` is idempotent by natural keys (product slug, customer email, shipping
method name, voucher code) and writes a dataset hash to channel metadata.
Historical orders are created with `stockUpdatePolicy=SKIP` so they never
consume the canonical stock, and are skipped when the first historical order
already exists (a failed partial batch is recovered from the snapshot).
Seeding uses the Admin GraphQL API (`adapter.js seed`) and is intentionally
slow (10k products, 20k variants, 10k media uploads, 5k customers with 10k
addresses, 5 vouchers, 5k historical orders).

Customer passwords are assigned through the Django shell because Saleor's
Admin GraphQL API has no password field. `SALEOR_CUSTOMER_PASSWORD` is read
from the environment inside the container, never from argv.

`reset.sh` restores the PostgreSQL custom-format dump, the media directory and
flushes Redis. It stops `api/worker/scheduler` during the restore by default
(`BENCH_STOP_SERVICES=0` to disable). The deadlock counter in
`pg_stat_database` is **not** reset by a restore; record a baseline or restart
the database when per-run deadlock counts matter.

## Adapter CLI

```bash
node adapter.js ping          # init: probe shop + channel
node adapter.js capabilities  # print capabilities.json
node adapter.js seed          # dataset only (seed.sh wraps this)
node adapter.js invariants    # run invariants.sql via psql
node adapter.js snapshot      # wrapper for fixtures/snapshot.sh
node adapter.js reset         # wrapper for fixtures/reset.sh
```

The module exports the contract operations both flat and under `operations`:
`init, seed, reset, login, logout, catalogList, productDetail, search, cartAdd,
cartUpdate, cartRemove, couponApply, checkout, pay, orderRead, adminRead,
adminMutate, invariants`, plus `register, forgotPassword, refresh, snapshot`.

Every HTTP call is tagged `{platform, family, operation, route, step}` through
`ctx.tag()` / `ctx.tags.add()` and the `x-commerce-bench-tags` header
(base64url JSON). `ctx.family` overrides the workload family (e.g.
`checkout_hot`), while setup traffic keeps `family: setup`.

## Authentication

- `tokenCreate(email, password)` returns a JWT access token (5 min default) and
  a refresh token (30 days).
- The adapter decodes `exp`, refreshes proactively 30 s before expiry with
  `tokenRefresh` (without an `Authorization` header), retries once on an
  `UNAUTHENTICATED` GraphQL error, and coalesces concurrent refreshes per
  session.
- `logout` calls `tokensDeactivateAll`, which revokes **all** JWT tokens of the
  user. Saleor has no per-session revocation (declared `partial`).

## Cart and checkout mapping

Saleor has no cart separate from checkout; the session's checkout is the cart.

| Benchmark op | Saleor |
|---|---|
| `cartAdd` | `checkoutCreate` (first call) + `checkoutCustomerAttach` + `checkoutLinesAdd` |
| `cartUpdate` | `checkoutLinesUpdate` (quantity <= 0 -> `checkoutLinesDelete`) |
| `cartRemove` | `checkoutLinesDelete` |
| `couponApply` | `checkoutAddPromoCode` |
| `checkout` | email + shipping/billing address + delivery method + `checkoutComplete` |
| `pay` | `transactionCreate` with `amountCharged` (fake provider) |
| `orderRead` | `order(id)` |

`productId` is resolved to a variant deterministically (round-robin across the
product's variants within a session). `addressId` is resolved from
`me.addresses` (customer session) or `customer(id)` (admin session with
`ctx.addressOwnerId`) and converted to an `AddressInput`.

The benchmark channel is created with `orderSettings.allowUnpaidOrders=true`,
so `checkout` creates the order and `pay` records the capture afterwards. This
matches the contract's ordering (`checkout` -> `pay(orderId)` -> `orderRead`).
Saleor's native storefront flow would charge the checkout first; that
difference is declared here rather than hidden.

## Fake payment provider

Saleor 3.23 has no built-in sandbox gateway: payment providers are apps. The
adapter plays a fake provider using an admin/staff token with `HANDLE_PAYMENTS`:

1. read the order total and existing transactions;
2. replay guard: if a transaction with `pspReference = bench-fake-order-<number>`
   exists, return it;
3. `transactionCreate(id: orderId, transaction: {name: "Bench Fake Provider",
   pspReference, amountCharged: total, availableActions: []})`.

This exercises the real Transactions data model (`payment_transactionitem`)
but not the payment-app webhook handshake. Idempotency for concurrent duplicate
captures is an app responsibility in Saleor, not core; the duplicate-capture
invariant measures the outcome instead of hiding it.

## Invariants

`invariants.sql` returns `metric|value` rows mapped to the verdict schema:

| Metric | Probe |
|---|---|
| `negative_stock` | `warehouse_stock.quantity < 0` |
| `oversold_orders` | distinct orders allocated against an oversold stock row |
| `duplicate_captures` | surplus charged transaction items per order and per PSP reference |
| `coupon_reuse` | voucher redemptions beyond `usage_limit` (single-use = 1) |
| `deadlocks` | `pg_stat_database.deadlocks` for the benchmark DB |

Table names are Saleor's Django defaults; they are documented at the top of
`invariants.sql`. The adapter runs the file through `ctx.sql()` when the
harness provides it, otherwise through `psql` using `SALEOR_DATABASE_URL`
(parsed into `PG*` environment variables, so the password never appears in
argv).

Correctness races from `docs/FAIRNESS.md` map as follows: stock races are
covered by `oversold_orders`/`negative_stock`; single-use coupons by
`coupon_reuse`; duplicate captures by `duplicate_captures`; concurrent cart
mutations by Saleor's checkout line matching (one line per variant by default,
`forceNewLine` is not used).

## Known semantic gaps

- No cart entity separate from checkout.
- No per-session JWT revocation (`logout` is `partial`).
- No sandbox payment gateway; `pay` is `partial` (fake provider over the
  Transactions API).
- Duplicate-capture protection is a payment-app responsibility.
- Password-reset email is asynchronous (Celery) and not readable in-band;
  `EMAIL_URL=console://` keeps it local (`forgotPassword` is `partial`).
- `register` creates an unconfirmed user; confirmation mail is asynchronous.
- GraphQL-only API: the `fuzz` family is `partial` (no REST surface).
- Discount model: vouchers are seeded through `voucherCreate`; Saleor also has
  the newer promotions system, which is not used here.

## Files

```
adapter.js          contract operations, GraphQL client, seeding, invariants, CLI
capabilities.json   per-operation status and reasons
compose.yml         pinned stack, cgroup_parent: bench-saleor, 4 GiB budget
.env.example        configuration names and non-secret defaults
fixtures/common.sh  shared fixture helpers (env, compose, PG* parsing)
fixtures/seed.sh    migrations, admin, dataset, customer passwords
fixtures/reset.sh   snapshot restore + Redis flush
fixtures/snapshot.sh pg_dump + media archive + checksums
invariants.sql      canonical correctness probes
tuning.md           oob vs tuned changes and equal-effort log
```

Generated state (`fixtures/.snapshot`, `runtime/media`, `.env`) is local and
must not be committed. All fixture identities are synthetic
(`@example.invalid`), there are no real payment, email or carrier integrations,
and telemetry is disabled.

## Handle manifest

`fixtures/seed.sh` writes `fixtures/handles.json` (mode 0600) from the seed.
Canonical `bench-product-00001` maps to Saleor's first product, slug
`bench-product-00000` (Saleor is 0-based); the single-use coupon is
`BENCH-SINGLE-USE` (percentage: `BENCH-PERCENT-10`). Order, address and shipping
handles are the GraphQL ids of the seeded rows.

The manifest also carries `customerPool` (128 seeded customers). VU `n` logs in
as `customerPool[n-1]`, deterministically and without cross-VU reuse, so
concurrent VUs never share a checkout or order. `fixtures/seed.sh` assigns the
shared `SALEOR_CUSTOMER_PASSWORD` to every `bench-customer-*` account; the
admin/staff identity is separate and never taken from this pool.
