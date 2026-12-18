# Fairness and correctness audit

Date: 2026-12-17
Scope: read-only audit of the adapter, harness, runner and dataset contracts.
Measurement configuration audited: `runner/bench.sh run` -> one k6 step ->
`runner/adapter-driver.js` -> `adapters/<platform>/adapter.js`, with the shared
Nginx edge and the SUT in one 2 vCPU / 4 GiB cgroup.

No stack was started, no load was sent and no file other than this report was
written. The SUT limits and durability settings are treated as fixed; the
recommendations below never propose changing them.

## Verdict in one paragraph

The *environment* is fair: the same parent cgroup, Nginx configuration, load
shape, seed, SLO and harness metric contract are applied to every stack, and
all payment/email/carrier/webhook effects are faked or disabled. The *work the
adapters are asked to do* is not comparable. The k6 harness dispatches every
operation with a `null` session and a fresh empty `state`, so only adapters that
self-bootstrap can work; Cartwright additionally keeps module-level session and
product caches across iterations. As a result, in the same family Cartwright
performs real HTTP work (and after the first product read, none), while Saleor,
Medusa, Bagisto and WooCommerce frequently do no HTTP at all and return a gap,
an expected negative or a configuration error. Those zero-work iterations are
still recorded as family samples, which lowers the measured p95 for the
platform that did the least work. Separately, Bagisto's tuned profile sets
`innodb_flush_log_at_trx_commit=2`, which is a durability trade forbidden by
`docs/FAIRNESS.md`.

## Evidence base

Read in full: `README.md`, `docs/FAIRNESS.md`, `docs/ADAPTER-CONTRACT.md`,
`docs/RUNNER.md`, `matrix.yaml`, `dataset.yaml`, `nginx/nginx.conf`,
`harness/` (README, CONTRACT-NOTES, `src/`, `k6/`), `runner/` (README, `lib/`,
`compose/`, `bench.sh`, `adapter-driver.js`), and all five
`adapters/*/{adapter.js,capabilities.json,compose.yml,tuning.md,invariants.sql}`
plus their fixture scripts. Line numbers are from the audited checkout.

---

## 1. Compliance matrix per platform x workload family

Status legend: **I** implemented, **P** partial / only some operations do
server work, **N** N/A or cannot execute under the harness as wired.
"HTTP/op" is the number of adapter HTTP requests per dispatch (excluding the
single driver POST), observed from the code path.

### 1.1 Cartwright (`adapters/cartwright/adapter.js`)

Session model: adapter-owned, `defaultSession` module singleton
(`adapter.js:653-659`). Client cache: module `productCache` (`:1056`).

| Family | Status | Logical operation (HTTP/op) | Auth/session | Cache | External effects | Invariants |
|---|---|---|---|---|---|---|
| catalog_reads | I | list 1; detail 1 first then 0 (`:1091-1107`); search 1 | optional JWT/cookie | product cache + Redis | none | full SQL (`invariants.sql`) |
| auth | I | login bootstrap 1 + login 1; refresh 1; logout 1; register 1-2; forgotPassword 1-2 | shared singleton; staff login can replace customer state (`:1652-1658`) | token in memory | local email | n/a |
| cart | I | add bootstrap 1 + resolve 0/1 + POST 1; update 1; remove 1; coupon 1 | shared singleton cart/line ids | product cache | none | n/a |
| checkout | P | checkout bootstrap 0-1 + address 0-1 + order 1; pay read 1 + intent 1 + verify 1; orderRead 0-1 or gap | shared singleton order/guest token | product cache | fake provider | full SQL |
| checkout_hot | P | identical to checkout; hot pool is never passed | same | same | same | same |
| admin | I | staff login 0-2 first time, then read 1 / mutate 1 | shared singleton can be staff | product cache | none | full SQL |
| fuzz | I | harness-owned, generic `/` route | none | n/a | none | n/a |

### 1.2 Saleor (`adapters/saleor/adapter.js`)

Session model: passed in; no cross-dispatch persistence. `adminSessionCache`
is a `WeakMap` keyed by the per-dispatch ctx (`:2317-2326`), so it never hits.

| Family | Status | Logical operation (HTTP/op) | Auth/session | Cache | External effects | Invariants |
|---|---|---|---|---|---|---|
| catalog_reads | I | list 1 (first 24); detail 1 (ID invalid -> negative); search 1 | optional JWT | Redis server cache | none | full SQL |
| auth | P | login 1; refresh 0 (auth error); logout 0 (no-op ok); register 1; forgotPassword 0 (arg mismatch) | session arg is `null` from harness | none | console email | n/a |
| cart | N | cartAdd 0 (auth error, `:2053-2055`); update/remove/coupon 0 (expected negative) | requires `session.checkoutId` | none | none | n/a |
| checkout | P | checkout 0 (expected negative); pay admin login 1 + order read 1 + maybe capture 1; orderRead 1 (invalid ID) | pay logs in admin, others use null | none | fake transaction | full SQL |
| checkout_hot | P | identical to checkout | same | same | same | same |
| admin | N | adminRead/adminMutate 1 unauthenticated -> auth error (`:2410-2415`) | no admin session is created | none | none | full SQL |
| fuzz | P | harness-owned; single GraphQL endpoint limits the surface | none | n/a | none | n/a |

### 1.3 Medusa (`adapters/medusa/adapter.js`)

| Family | Status | Logical operation (HTTP/op) | Auth/session | Cache | External effects | Invariants |
|---|---|---|---|---|---|---|
| catalog_reads | I | list 1; detail 1 (404); search 1 | optional bearer | Redis | none | partial SQL |
| auth | P | login 1-2; refresh gap; logout 0 (ok, `:403-415`); register/forgotPassword gap | session arg `null` | none | none | n/a |
| cart | P | add 3 (create cart + detail + line); update/remove/coupon gap (`:264-269`) | no cart id survives a dispatch | none | none | n/a |
| checkout | P | checkout gap (no cart); pay 1 + admin login 1 + capture 1; orderRead 1 | admin login per operation (`:272-295`) | none | manual provider | partial SQL |
| checkout_hot | P | identical to checkout | same | same | same | same |
| admin | I | admin login 1 + request 1 per dispatch | per-dispatch admin session | none | none | partial SQL |
| fuzz | I | harness-owned | none | n/a | none | n/a |

### 1.4 Bagisto (`adapters/bagisto/adapter.js`)

| Family | Status | Logical operation (HTTP/op) | Auth/session | Cache | External effects | Invariants |
|---|---|---|---|---|---|---|
| catalog_reads | P | list 1 (limit 24); detail 1 (SKU mismatch -> unmarked error); search 1 | optional cookie jar | Redis | none | partial MySQL |
| auth | P | login 1 (may be rejected); logout 0-2; refresh/register/forgotPassword N/A | cookie jar per call | none | log mail | n/a |
| cart | P | add 1-2 (detail + POST); update/remove/coupon 1 but depend on a prior cart | no session persists | none | none | n/a |
| checkout | N | checkout 0 (address config error, `:889-891`); pay 1-2 (places order); orderRead 1-2 | no session/address in driver ctx | none | COD, no capture | partial MySQL |
| checkout_hot | N | identical to checkout | same | same | same | same |
| admin | N | 0 HTTP (auth error, `:1153-1159`); with a session, web datagrid calls | requires a prior admin login | none | none | partial MySQL |
| fuzz | I | harness-owned | none | n/a | none | n/a |

### 1.5 WooCommerce (`adapters/woocommerce/adapter.js`)

| Family | Status | Logical operation (HTTP/op) | Auth/session | Cache | External effects | Invariants |
|---|---|---|---|---|---|---|
| catalog_reads | I | list 1; detail 1 (404); search 1 | no session needed | object cache (off oob / on tuned) | none | partial MySQL |
| auth | P | login 0 (expects username, gets email); logout 0; refresh 0; register/forgotPassword gap | session discarded | none | none | n/a |
| cart | N | 0 HTTP: `ensureStoreContext` requires a session (`:366-381`) | none in driver ctx | n/a | none | n/a |
| checkout | N | 0 HTTP for checkout/pay/orderRead unless order key or admin credentials exist | none | order map per session (empty) | fake gateway | partial MySQL |
| checkout_hot | N | identical to checkout | same | same | same | same |
| admin | N | 0 HTTP: consumer key/secret are not in ctx (`:128-146`) | none | none | none | partial MySQL |
| fuzz | P | harness-owned | none | n/a | none | n/a |

### 1.6 Cross-platform contract matrix

| Concern | Cartwright | Saleor | Medusa | Bagisto | WooCommerce |
|---|---|---|---|---|---|
| Dataset counts (products / variants / customers / orders / coupons / shipping / tax) | 10000 / 2 / 5000 / 5000 / 5 / 3 / 2 | same | same | **20000 sellable SKUs**, 2 per logical product; 200 hot | same |
| Media | 1 PNG per product | 1 PNG per product | **none seeded** | **none seeded** | 1 PNG per product, **different bytes** |
| Stable product handle | `bench-product-00001` (`seed.py:109-118`) | `bench-product-00000` (`adapter.js:1076`) | `bench-product-0` (seed.ts:305) | `BENCH-P00000-S` | numeric ID / `BENCH-000001` |
| Durability | PG fsync/sync_commit/full_page_writes on | PG defaults (on) | PG sync_commit/fsync on | **tuned: `innodb_flush_log_at_trx_commit=2`** | MySQL flush=1 both profiles |
| Cgroup parent | declared on all services | declared | declared | declared | declared |
| Per-service memory limits | 3776 MiB + Nginx 256 | 3776 MiB + Nginx 256 | 3584 MiB + Nginx 256 | 3584 MiB + Nginx 256 | **none** |
| CPU limits | none per service; parent 2 vCPU | same | same | same | same |
| Expected-negative marking | typed, mostly consistent | HTTP 4xx marked; GraphQL codes mixed | typed by `negativeStatus` | **mostly unmarked; 422 can return ok** | typed |
| Retries / timeouts | 401 refresh retry; 30 s timeout | proactive refresh + retry; 30 s | none; 15-30 s | none; **no HTTP timeout** | none; 30 s |
| Pagination | Django page number, vendor page size | Relay cursor, `first=24` (ignores `ctx.pageSize`) | offset cursor, limit 20 | page/limit 24 | page/per_page 20 |
| Admin vs storefront | admin reads HTML pages; product writes use storefront endpoints | GraphQL admin, same endpoint | separate Admin API | admin web session/datagrid | REST v3 with basic auth |

---

## 2. Findings

Severity: **P0** invalidates the comparison, **P1** material bias,
**P2** documentation or minor.

### P0 - invalidates comparison

**P0-1. No session or state survives a dispatch (except in Cartwright).**
`harness/k6/lib/harness.js:207-252` builds every operation's arguments with
`null` as the session (`login` gets credentials, `adminRead` gets `null`,
`cartUpdate` gets a literal `lineId: 'bench-line'`, `pay`/`orderRead` get
`'bench-order-00001'`). `runner/adapter-driver.js:324` gives each dispatch
`state: {}`. Only Cartwright hides a module singleton:
`adapters/cartwright/adapter.js:653-659` (`defaultSession`).
Fairness impact: Cartwright accumulates a cart, line ids, order ids, tokens and
a staff session across iterations; the other four adapters get a cold process
state every time. WooCommerce cannot even enter its cart/checkout code
(`adapters/woocommerce/adapter.js:366-381`), Bagisto cannot read admin
(`:1153-1159`), Saleor cannot create a checkout (`:2053-2055`) and Medusa cannot
update a cart (`:264-269`). The measurement therefore compares adapter
self-bootstrap behaviour, not platform capacity.

**P0-2. Cartwright caches product responses across the whole run.**
`adapters/cartwright/adapter.js:1056` declares a module-level `productCache`;
`:1091` returns it before any HTTP and `:1107` fills it. The adapter module is
loaded once per driver process (`runner/adapter-driver.js:238-259`,
`loadAdapterModule` uses the require cache). Fairness impact: after the first
`productDetail`, the 25 % productDetail share of `catalog_reads` costs zero
server work, and `cartAdd`/`inventory.adjust` reuse it too. Every other adapter
performs the read every time.

**P0-3. Cartwright shares one mutable session across families and VUs.**
`ensureSession` (`adapter.js:653-659`) returns one global object.
`ensureStaff` logs in as staff and copies that into the same object
(`:1652-1658`), so an admin iteration turns the cart/checkout session into a
staff session; concurrent VUs also mutate the same cart and order fields.
Fairness impact: cross-family state coupling that no other adapter has, and a
data race that can create or hide orders depending on iteration ordering.

**P0-4. Bagisto's tuned profile trades durability.**
`adapters/bagisto/tuning.md:38` sets
`MYSQL_INNODB_FLUSH_LOG_AT_TRX_COMMIT=2` and
`adapters/bagisto/compose.yml:77` interpolates it. `docs/FAIRNESS.md:35`
requires `innodb_flush_log_at_trx_commit=1` for MySQL/MariaDB. Fairness impact:
tuned Bagisto can acknowledge transactions without a per-commit log flush,
which is exactly the forbidden throughput-for-durability trade. The other four
platforms keep flush=1. This alone invalidates tuned-profile results.

**P0-5. The harness's canonical handles do not identify any platform object
except Cartwright's slug.**
`harness/k6/lib/harness.js:347-355` hardcodes
`productIds: ['bench-product-00001']`, `orderIds: ['bench-order-00001']`,
`addressId: 'bench-address-00001'`, `shippingMethodId: 'bench-shipping-00001'`
and `:230-233` uses `lineId: 'bench-line'`, `coupon: 'BENCH-10'`. Only
Cartwright converts the product handle to a real slug
(`adapter.js:1058-1062`). Saleor expects opaque GraphQL IDs, Medusa its own
product IDs, Bagisto a SKU such as `BENCH-P00000-S`, WooCommerce numeric IDs.
Even the slugs differ by one: Cartwright seeds `bench-product-00001..10000`
(`fixtures/seed.py:109-118`), Saleor `bench-product-00000..9999`
(`adapter.js:1076`), Medusa `bench-product-0..9999` (seed.ts:305). Fairness
impact: `productDetail`, cart, checkout, pay, orderRead and admin operations
target nonexistent objects on four platforms, producing 404s, expected
negatives or config errors that look like platform behaviour.

**P0-6. Gaps and no-HTTP negatives are recorded as fast family samples.**
`harness/src/dispatch.js:118-137` records every dispatch, and
`harness/src/metrics.js:88-102` always adds `bench_family_duration_ms`,
`bench_family_outcome` and `bench_iteration`. A capability gap or a
pre-HTTP expected negative contributes a near-zero duration with
`unexpected_error_rate = 0`. Fairness impact: Saleor's cart family and Medusa's
cart family, which mostly do no work, get much lower p95 than Cartwright's cart
family, which performs real HTTP. The SLO threshold
`bench_family_duration_ms{family:...}` (`harness/src/scenarios.js:55-63`)
therefore rewards not working.

### P1 - material bias

**P1-1. The coupon code used by the harness exists on no platform.**
`harness/k6/lib/harness.js:233-234` sends `BENCH-10`. Seeded codes are
Cartwright `BENCH-PCT10` (`fixtures/seed.py:261`), Saleor `BENCH-PERCENT-10`
(`adapter.js:1644`), Medusa `BENCH-PCT` (seed.ts:424), Bagisto `BENCH-PCT10`
(`BenchDatasetSeeder.php:433`), WooCommerce's own set. Impact: `couponApply`
never redeems a coupon and the single-use coupon race cannot be exercised.

**P1-2. `checkout_hot` is exactly `checkout`.**
`matrix.yaml:54-56` sets `product_pool: hot`; `harness/src/schedule.js:289-296`
returns `productPool`; `harness/k6/lib/harness.js:377-380` reads only
`family`/`operation`, and `genericArgs` (`:207-252`) never uses the pool. Impact:
the hot-SKU contention target is not exercised and one seventh of the matrix
duplicates another family.

**P1-3. Payment semantics differ by platform.**
Cartwright performs intent + verify (`adapter.js:1557-1637`), Medusa captures
through the Admin API (`adapter.js:763-820`), Saleor creates a transaction
(`adapter.js:2328-2381`). Bagisto's `pay` places the order with cash-on-delivery
and performs no capture (`adapter.js:1023-1062`), and WooCommerce's `pay` reads
the order first and returns `alreadyPaid` without capturing when checkout's
synchronous fake gateway already marked it paid (`adapter.js:1094-1103`).
Impact: two platforms skip the payment work that three others perform.

**P1-4. Bagisto's `checkout` does not place an order.**
`adapters/bagisto/adapter.js:889-984` only sets address, shipping and payment
methods; the order is created by `pay` (`:1026-1034`). In the matrix, checkout
is 50 % and pay 30 % (`matrix.yaml:52-53`), so Bagisto's order-placement write
lands in the smaller bucket while the other platforms place the order in
`checkout`.

**P1-5. Saleor's tuned profile is never applied.**
`adapters/saleor/tuning.md:22-23` says a `compose.tuned.yml` override is
layered, but the file does not exist, and `runner/lib/compose.sh:68-72` only
adds an overlay for WooCommerce. Impact: Saleor "tuned" runs are oob runs, so
the oob-vs-tuned comparison is invalid for Saleor.

**P1-6. Bagisto models two variants as two separate simple products.**
`adapters/bagisto/fixtures/BenchDatasetSeeder.php:284-305` inserts
`products * variants` rows as independent simple products; there is no parent.
Impact: 20,000 catalog rows instead of 10,000, 200 hot sellable rows instead of
100, and twice the stock per logical product. Catalog reads and stock
contention are not comparable, even though the logical intent is documented in
`bagisto/capabilities.json:91`.

**P1-7. Media parity is broken.**
Medusa (`fixtures/medusa-app/src/scripts/seed.ts`) and Bagisto
(`BenchDatasetSeeder.php`) never create product images. Cartwright and Saleor
seed the same 1x1 PNG (`cartwright/fixtures/seed.py:58-61`,
`saleor/adapter.js:1069-1074`), but WooCommerce seeds a different PNG
(`woocommerce/fixtures/seed.php:166-170`). `dataset.yaml:27-30` requires the
same files, dimensions and bytes. Impact: media metadata and any media-serving
workload are not comparable.

**P1-8. Page size and pagination are not normalized.**
Saleor uses `first=24` and ignores `ctx.pageSize` (`adapter.js:2004-2009`),
Bagisto uses `limit=24` (`adapter.js:664`), Medusa 20 (`adapter.js:423`),
WooCommerce 20 (`adapter.js:659`), and Cartwright sends only `?page=N` with the
vendor default (`adapter.js:1126-1136`). Impact: response size, DB work and
serialization cost per iteration differ for the same logical operation.

**P1-9. `init` does different work and uses different family tags.**
Cartwright probes 3 endpoints tagged `setup` (`adapter.js:752-796`), Saleor 1
GraphQL query tagged `setup` (`:1863-1869`), Medusa 1 health request tagged
`ctx.family || 'meta'` (`:301-315`), Bagisto 1 request tagged `lifecycle`
(`:413-420`), WooCommerce 1 namespace request tagged `platform` plus a cart
prime tagged `catalog_reads` and an optional admin probe tagged `admin`
(`:387-433`). Impact: see the line-760 resolution below.

**P1-10. Hidden auth refresh/retry differs.**
Cartwright retries once on 401 after refreshing the token
(`adapter.js:518-530`), Saleor refreshes proactively and retries auth errors
(`adapter.js:493-523`, `:605-646`). Medusa, Bagisto and WooCommerce do neither.
Impact: resilience and extra HTTP differ for the same auth workload.

**P1-11. Bagisto has no HTTP timeout.**
`bagisto/adapter.js:182-289` issues `fetch` through the injected client with no
`AbortSignal`/timeout; the others bound requests (Cartwright/Saleor 30 s,
Medusa 15-30 s, Woo 30 s). Impact: a slow Bagisto request can hold a VU and
inflate latency without limit, or hang past the run.

**P1-12. Expected-negative classification is inconsistent.**
Bagisto throws plain `PlatformError` for 4xx on cart/checkout/admin
(`adapter.js:753-759`, `:913-919`, `:1281-1288`) and treats a 422 coupon as
`{applied:false}` success (`:816-840`). Saleor marks HTTP 4xx but only
`GRAPHQL_ERROR`/`INVALID` GraphQL errors (`saleor/adapter.js:457-487`). Medusa,
WooCommerce and Cartwright use explicit expected classes. Impact:
`bench_unexpected_error_rate` penalizes Bagisto for provoked negatives and
credits a failed coupon as success.

**P1-13. Auth operation arguments do not match adapter signatures.**
The harness passes `{user:{email,password}}` to `register`/`forgotPassword`
(`harness.js:245-248`), while Saleor expects `{email,password}` /
`{email}` (`saleor/adapter.js:1966`, `:1986`) and WooCommerce's `login` expects
`login`/`username`, not `email` (`woocommerce/adapter.js:507-510`). Impact:
these operations fail on argument parsing rather than platform behaviour.

**P1-14. Admin paths and response shapes are not equivalent.**
Cartwright admin reads are HTML dashboard/audit/health pages and its admin
product writes use the storefront product endpoints
(`cartwright/adapter.js:1666-1676`, `:1811-1847`); Saleor and Medusa use Admin
APIs/GraphQL, Bagisto a web datagrid session, WooCommerce REST v3. Page sizes
also differ (Cartwright `page_size=20`, Saleor `first=50`, others vendor
default). Impact: the admin family measures different surfaces.

**P1-15. The 5xx SLO is not observed for adapter traffic in driver mode.**
In `runner/adapter-driver.js`, adapter errors are returned as HTTP 200 bodies
(`:539-551`), so the k6 HTTP bridge only sees the driver POST. The
`bench_http_5xx_rate` threshold (`harness/src/scenarios.js:55-63`) therefore
never sees a platform 500 in non-fuzz families. `bench_unexpected_error_rate`
catches classified errors, but "zero sustained 5xx" is not actually measured.

### P2 - documentation or minor

**P2-1. Documented memory headroom omits Nginx.** Cartwright
(`compose.yml:15-24`) and Saleor (`:14-22`) claim 320 MiB headroom, Medusa
(`:4-6`) and Bagisto (`:15-16`) claim 512 MiB. The Nginx overlay has a
256 MiB limit (`runner/compose/nginx.compose.yml:31`) and runs in the same
cgroup, so real headroom is 64 MiB (Cartwright/Saleor) and 256 MiB
(Medusa/Bagisto). Limits are caps, not usage, but the documented budget is
wrong.

**P2-2. Redis durability treatment differs and broker use is not clearly
"cache only".** Cartwright, Saleor and Medusa use Redis as Celery/event-bus or
lock storage while persistence is disabled in tuned (or by default). The
fairness rule allows disabling only when every platform treats Redis as a
non-durable cache (`docs/FAIRNESS.md:36-37`). The outbox argument is plausible
but is not proven for every workflow.

**P2-3. The k6 image is floating by default.** `runner/bench.sh:337-339`
defaults to `grafana/k6:latest`; it is never pulled, but a locally cached
`latest` is not a pinned version.

**P2-4. WooCommerce compose images are not digest-pinned.**
`woocommerce/compose.yml:39,66,118,153` use tags without digests, unlike the
other stacks (`docs/ADAPTER-CONTRACT.md:56-57`).

**P2-5. Fuzz routes are empty, so every platform fuzzes `/` only.**
`harness/k6/lib/harness.js:341-346` passes `routes: []`;
`harness/src/fuzz.js:281-282` falls back to `GENERIC_ROUTES`. This is identical
across platforms (fair) but does not exercise platform routes.

**P2-6. `maxRetries` is dead configuration.** `cartwright/adapter.js:231-232`
and `saleor/adapter.js:198-199` parse it, but no request path uses it.

**P2-7. Dataset/matrix source quirks are known but unresolved.**
`dataset.yaml` promises a seed it does not contain and is a Markdown table;
`matrix.yaml` is not strict YAML. They are documented in
`harness/CONTRACT-NOTES.md`, so this is a documentation debt, not a new bias.

**P2-8. Setup-tag contamination is latent today.** `init` is not dispatched by
the k6 runtime (`harness.js:370-372` setup only returns a timestamp; the run
loop never calls `init`), so the family-tag problem in P1-9 does not affect a
current measured run. It becomes active the moment a runner or warm-up step
calls `init` inside the measurement window.

**P2-9. WooCommerce's tuned profile adds a cron worker inside the SUT
budget.** `woocommerce/compose.yml:149-171` starts a `cron` service only in
tuned. It is documented tuning, but it changes the number of processes
competing for the same 2 vCPU / 4 GiB.

---

## 3. Line-760 resolution (Cartwright `init` probes)

Code: `adapters/cartwright/adapter.js:752-796`. The probe helper at `:755-763`
tags each request `family: 'setup'`; `tagRequest` (`:333-338`) deliberately
preserves `setup` instead of overwriting it with `ctx.family`.

What happens to those requests:

1. **Per-family latency/outcome trends: not contaminated.**
   `bench_op_duration_ms`, `bench_family_duration_ms`, `bench_op_outcome`,
   `bench_family_outcome` and `bench_unexpected_error_rate` are emitted only by
   `recordOperation` for dispatches (`dispatch.js:118-137`,
   `harness.js:429-443`). `init` is not in any matrix family
   (`matrix.yaml:41-62`), so it is never a dispatched workload operation.
2. **Global HTTP metrics: contaminated if `init` runs during measurement.**
   The k6 tagged HTTP bridge records `bench_http_status` and
   `bench_http_5xx_rate` for every request regardless of family
   (`harness.js:131-132`). `bench_http_5xx_rate` has an unfiltered threshold
   (`scenarios.js:55-63`), and `steps.js:113-115` plus `slo.js:28-31` count any
   status >= 500 across all families. Cartwright's `init` explicitly tolerates
   a `503` from `/health/` when a background check is degraded
   (`adapter.js:766-777`), so a tolerated setup response could trip the
   "zero sustained 5xx" SLO.
3. **Driver mode hides them entirely.** In a real run the probes execute inside
   `runner/adapter-driver.js` and their tags/statuses never reach k6; only the
   single driver POST is measured. So today the contamination is latent
   (also P2-8), not active.
4. **Init work is not comparable across adapters.** Cartwright does 3 requests,
   Saleor 1 (`setup`), Medusa 1 (`meta`/current family), Bagisto 1
   (`lifecycle`), WooCommerce 1-3 (`platform`, `catalog_reads`, `admin`).
   See P1-9.

Exact recommended fix:

```js
// harness/src/metrics.js
export const SETUP_FAMILIES = Object.freeze(['setup', 'meta', 'lifecycle', 'platform']);
export function isSetupFamily(family) { return SETUP_FAMILIES.includes(String(family)); }

// harness/k6/lib/harness.js, createTaggedHttp (around lines 131-132)
if (!isSetupFamily(family)) {
  registry.counter(METRIC_NAMES.HTTP_STATUS, 1, { ...tags, status: String(res.status) });
  registry.rate(METRIC_NAMES.HTTP_5XX_RATE, Number(res.status) >= 500 ? 1 : 0, { platform, phase, family });
}

// harness/src/steps.js, bench_http_status case (lines 113-115)
case 'bench_http_status':
  if (!isSetupFamily(sample.tags.family)) {
    bucket.statusCounts[String(sample.tags.status)] =
      (bucket.statusCounts[String(sample.tags.status)] || 0) + sample.value;
  }
  break;
```

Then normalize the adapters so every `init` probe is tagged
`family: 'setup'`: Medusa `adapter.js:310` (`ctx.family || 'meta'` -> `'setup'`),
Bagisto `adapter.js:417` (`lifecycle` -> `setup`), WooCommerce
`adapter.js:394-431` (`platform`, `catalog_reads`, `admin` -> `setup`, or move
the cart prime and admin probe out of `init` into an explicit warm-up). Run
`init` once in `setup()` or in the runner preflight, never inside the arrival
window. Cartwright's line 760 itself is already correct and should stay
`family: 'setup'`.

---

## 4. What is already fair

- One parent cgroup per stack (`bench.slice`) with the same 2 vCPU / 4 GiB /
  no-swap limit, and the generator in `benchgen.slice`
  (`docs/FAIRNESS.md:5-8`, `runner/lib/compose.sh:29-38`).
- The same Nginx image/config/edge path for every stack, inside the SUT budget
  (`nginx/nginx.conf`, `runner/compose/nginx.compose.yml`), and every adapter
  compose file declares `cgroup_parent`.
- The same open-loop load shape, seed, burst/lull events, family weight
  windows, think time and SLO for every platform
  (`harness/src/schedule.js`, `matrix.yaml`).
- The same harness metric names, outcome taxonomy and fuzz library; fuzz is
  harness-owned and identical across platforms.
- No real external effects: payments are fake/manual/COD, email is console/log/
  locmem, no carrier or webhook is contacted.
- Durability is on for the PostgreSQL stacks and for WooCommerce in both
  profiles; only Bagisto's tuned profile violates it.
- No per-service CPU quota differences: every platform shares the same
  2 vCPU parent.
- Capability gaps are declared and classified as non-failures by design.
- The same result collector, verdict schema and report path are used for all
  platforms.

## 5. Recommended fixes (no SUT-limit or durability changes)

1. Give the harness a per-VU session store, or require every adapter to
   self-bootstrap within one operation, and use the same convention for all
   five adapters. Do not rely on module singletons.
2. Remove Cartwright's module-level `productCache` and `defaultSession`, or
   scope both to one dispatch/ctx.
3. Revert Bagisto's tuned `innodb_flush_log_at_trx_commit` to 1.
4. Publish one canonical handle map (product, variant, customer, address,
   shipping method, order, coupon) per platform and pass real platform ids
   from the seed manifest instead of the hardcoded Cartwright strings.
5. Record capability gaps and expected negatives in separate counters, and
   exclude them from the p95 trend used for the family SLO.
6. Align page size (`ctx.pageSize`), coupon codes, media bytes/counts, product
   cardinality, init probes and expected-negative marking across adapters.
7. Add the missing Saleor tuned overlay and apply it in the runner, or delete
   the claim.
8. Make `checkout_hot` actually draw from the hot product pool.
