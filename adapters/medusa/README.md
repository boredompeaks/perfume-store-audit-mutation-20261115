# Medusa adapter

Maps the commerce-bench operations onto **Medusa v2** through the Store API,
Admin API and Auth API. The adapter is plain JavaScript (ESM) and has no Medusa
imports; it only speaks HTTP.

```
adapters/medusa/
  adapter.js                  contract operations + tagged HTTP layer
  capabilities.json           supported / partial / N/A per operation
  compose.yml                 pinned API, worker, PostgreSQL, Redis stack
  .env.example                non-secret configuration names
  invariants.sql              negative stock, oversell, duplicate capture, coupon reuse
  tuning.md                   oob vs tuned, equal-effort log
  fixtures/
    seed.sh                   canonical dataset load
    snapshot.sh               DB + uploads snapshot
    reset.sh                  restore snapshot (or re-seed)
    medusa-app/               pinned Medusa application shell
      package.json            @medusajs/* 2.24.3
      medusa-config.ts        Redis modules, worker mode, DB pool
      Dockerfile              node 22 digest + pinned npm deps
      src/scripts/seed.ts     deterministic dataset generator
```

## Version pinning

| Component | Pin | Source |
|---|---|---|
| Medusa (`@medusajs/medusa`, `framework`, `cli`) | **2.24.3** | https://registry.npmjs.org/@medusajs/medusa/latest (resolved 2026-12-17) |
| Node runtime | `node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070` | https://hub.docker.com/v2/repositories/library/node/tags/22-bookworm-slim |
| PostgreSQL | `postgres:16.15-alpine@sha256:aa6cb33cf4c19c765cefcf48d96176258800870a9a1e930ad126200f9d825139` | https://hub.docker.com/v2/repositories/library/postgres/tags/16.15-alpine |
| Redis | `redis:7.2.17-alpine@sha256:2f66de68111e64c3927859f158f8e666066dae2b97d9f82770a6f37a5aa1c335` | https://hub.docker.com/v2/repositories/library/redis/tags/7.2.17-alpine |

`MEDUSA_VERSION` is also a compose build arg. The Dockerfile fails the build if
it disagrees with `fixtures/medusa-app/package.json`. There is no official
prebuilt Medusa application image: Medusa is an application you build, so the
API/worker images are built from the pinned npm packages on the pinned Node
base.

Deployment topology is Medusa's documented production shape: PostgreSQL,
Redis, and the application in **server** and **worker** modes
(https://docs.medusajs.com/learn/deployment/general).

## Isolation and sizing

- Every service sets `cgroup_parent: bench-medusa`. The runner enforces
  2 vCPU / 4 GiB / no swap on that parent (`docs/RUNNER.md`).
- Per-service memory limits: PostgreSQL 1024 MiB, Redis 256 MiB, API
  1280 MiB, worker 1024 MiB = **3.5 GiB**, leaving 512 MiB of headroom inside
  the 4 GiB parent.
- The load generator must run in a separate cgroup.

## Deploy

```bash
cd adapters/medusa
cp .env.example .env          # fill every __SET_AT_INTEGRATION__ value
docker compose build
docker compose up -d
docker compose ps
curl -fsS http://localhost:9000/health
```

No secrets are stored in this repository. `.env` is gitignored.

## Seed, snapshot, reset

```bash
cd adapters/medusa
./fixtures/seed.sh           # migrate + admin user + canonical dataset
./fixtures/snapshot.sh       # quiesced DB + uploads snapshot
./fixtures/reset.sh          # restore snapshot between measured runs
```

`seed.sh` prints a redacted summary and writes `fixtures/.seed.json`
(mode 600) with the publishable key, region, sales channel, stock location,
shipping option ids and payment provider id. `FORCE_SEED=1 ./fixtures/seed.sh`
re-runs the seed (the script is idempotent by store metadata `bench_seed_id`).

Seed contents follow `dataset.yaml`: 20 categories, 10,000 products × 2
variants, 100 hot SKUs, 5,000 login-capable customers × 2 addresses, 5
promotions, 5,000 historical orders, 3 shipping options. Emails are
`*@bench.invalid`; the manual payment provider is used; no notification leaves
the local provider.

## Adapter context

`adapter.js` reads everything from `ctx`:

| Key | Purpose |
|---|---|
| `ctx.baseUrl` | Medusa API origin, e.g. `http://localhost:9000` |
| `ctx.publishableKey` | `x-publishable-api-key` for Store API |
| `ctx.regionId`, `ctx.salesChannelId` | cart/region defaults |
| `ctx.adminEmail`, `ctx.adminPassword` | Admin API JWT (lazily fetched) |
| `ctx.paymentProviderId` | default `pp_system_default` |
| `ctx.searchIndex` | `true` to use `POST /store/search` instead of product query |
| `ctx.recordRequest(record)` | receives every tagged request record |
| `ctx.runFixture`, `ctx.execFile` | used by `seed()` / `reset()` |
| `ctx.runSql`, `ctx.db.query`, `ctx.execFile` | used by `invariants()` |
| `ctx.customerEmail`, `ctx.cartId` | optional defaults |

A login session is `{ type, token, email, customerId, cartId, lineId, orderId }`.
Cart state is stored on the mutable session object.

## API mapping

| Operation | Medusa route(s) |
|---|---|
| `login` (customer) | `POST /auth/customer/emailpass`, `GET /store/customers/me` |
| `login` (admin) | `POST /auth/user/emailpass` |
| `catalogList` | `GET /store/products` |
| `productDetail` | `GET /store/products/{id}` |
| `search` | `GET /store/products?q=` (or `POST /store/search` when enabled) |
| `cartAdd` | `POST /store/carts`, `POST /store/carts/{id}/line-items` |
| `cartUpdate` / `cartRemove` | `POST` / `DELETE /store/carts/{id}/line-items/{line_id}` |
| `couponApply` | `POST /store/carts/{id}/promotions` |
| `checkout` | `POST /store/carts/{id}` → shipping method → `POST /store/payment-collections` → payment session → `POST /store/carts/{id}/complete` |
| `pay` | `GET /store/orders/{id}`, `POST /admin/payments/{id}/capture` |
| `orderRead` | `GET /store/orders/{id}` |
| `adminRead` | `GET /admin/{resource}[/{id}]` |
| `adminMutate` | allow-listed admin POST/DELETE routes |

Every request emits one record with `platform`, `family`, `operation`, `route`,
`step`, `method`, `status`, `duration_ms`.

## Auth model

- **Store API**: publishable key header `x-publishable-api-key`; customer
  authentication is a bearer JWT from `/auth/customer/emailpass`.
- **Admin API**: bearer JWT from `/auth/user/emailpass` (a cookie session is
  also supported by Medusa, but the adapter uses JWT).
- **Logout**: JWT bearer tokens are stateless, so logout only discards the
  token locally. Declared `partial`.

## Capability gaps

- `logout` is local discard only (stateless JWT).
- `search` is a Postgres product query unless a search index is configured;
  declared `partial`.
- `pay` uses the manual provider `pp_system_default` and an Admin API capture;
  no real gateway is contacted.
- `invariants` requires SQL access. Counters are conservative:
  `oversold_orders` counts inventory items whose active reservations exceed
  stock (each implies an oversold order), and `duplicate_captures` combines
  multiple capture rows per payment with over-captured payments.
- `forgotPassword` is `N/A`: it needs a notification provider and the reset
  token flow, which the benchmark deliberately disables.
- `refresh` is `N/A`: the adapter uses bearer JWTs and re-login, not refresh
  tokens.

## Known gaps and blockers

1. **Nothing was run.** Per the authoring-only phase, no docker, compose, build
   or load was executed. Seed script module/workflow calls, shipping-option
   setup, historical-order fields and the invariant SQL must be validated at
   integration against 2.24.3.
2. **No lockfile.** Top-level Medusa packages are pinned exactly, but
   transitive npm resolution is not frozen until `package-lock.json` is
   committed at integration.
3. **Search index.** `POST /store/search` needs the search module/index
   configured; oob uses the product query path.
4. **Uploads.** The adapter uploads the canonical `media/bench-product.png`
   through Medusa's file module and attaches the returned URL as each
   product's thumbnail/image; `snapshot.sh` archives `/app/static`.
5. **Worker readiness.** The worker has no HTTP health endpoint; the runner
   should use process/log readiness, not a container healthcheck.

## Security

- `.env` is gitignored; only names and placeholders are committed.
- Fixture identities use the non-routable `bench.invalid` domain.
- No real email, payment, carrier or webhook is configured.
- `fixtures/.seed.json` contains a publishable key and is written mode 600,
  gitignored.

## Handle manifest

`fixtures/seed.sh` writes `fixtures/handles.json` (mode 0600) from the seed
result. Canonical `bench-product-00001` maps to Medusa's first product, handle
`bench-product-0` (Medusa is 0-based); the single-use coupon is `BENCH-SINGLE`
(percentage: `BENCH-PCT`). Order, address and shipping handles are Medusa ids.
