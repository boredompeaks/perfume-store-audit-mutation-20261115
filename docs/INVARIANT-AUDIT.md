# Invariant audit

Date: 2026-12-17
Scope: `adapters/*/invariants.sql` plus the invariant/race sections of
`docs/FAIRNESS.md`, `docs/FAIRNESS-AUDIT.md`, `dataset.yaml` and the
`capabilities.json` files. Authoring-only: no stack was started, no load was
sent, and no secrets were read.

Method: static schema inspection against the pinned platform sources, then
syntax parsing and a synthetic-data execution test of the queries. Sources used:

| Platform | Schema evidence |
|---|---|
| Cartwright | `fixtures/.snapshot/cartwright.dump` (`CREATE TABLE` statements) and the pinned Cartwright source in `/home/boredompeaks/cartwright/backend` (`products/models.py`, `orders/models.py`, `orders/inventory.py`, `orders/state.py`) |
| Saleor | `saleor/{warehouse,order,payment,discount,checkout}/models.py` at tag `3.23.55` |
| Medusa | module migration snapshots for `@medusajs/*` `v2.24.3` (`inventory`, `payment`, `promotion`, `order`) and the `order-promotion` link definition |
| Bagisto | Bagisto `v2.5.2` migrations and payment/order repositories |
| WooCommerce | WooCommerce `11.4.1` `plugins/woocommerce/src/Checkout/Helpers/ReserveStock.php` and HPOS lookup tables |

## Severity

- **P0** - the invariant silently reports `0` (or errors) when a violation
  exists, so a broken platform can look correct.
- **P1** - the invariant can miss the documented race or can false-positive.
- **P2** - semantics, documentation or operational detail.

## Findings

### P0

**P0-1. Bagisto runs an inline copy, not `invariants.sql`.**
`adapters/bagisto/adapter.js:1300-1346` defines `INVARIANT_SQL` and executes
that. The file is documentation only. The inline copy still:
- filters `order_transactions.type` on `capture`/`sale`, but Bagisto writes the
  payment method (for example `cashondelivery`) as the type, so
  `duplicate_captures` reads `0` on the normal payment path;
- groups by `transaction_id` while selecting `order_id`, which MySQL 8 rejects
  under `ONLY_FULL_GROUP_BY`;
- reads `cart_rule_coupons.times_used`, a platform counter, for coupon reuse;
- emits `SHOW GLOBAL STATUS` for deadlocks, which is not a `metric|value` row.

The task forbids editing adapter files, so this file-level fix does not reach
the Bagisto runtime yet. This is the single largest remaining gap.

**P0-2. Medusa's duplicate-capture query referenced a non-existent column.**
It read `payment.captured_amount`; the v2.24.3 `Payment` model has only
`amount`, `captured_at` and the `capture` rows. The query would fail (and take
the whole invariant probe down) instead of reporting duplicates.

### P1

**P1-1. Oversell was grouped per order (Cartwright) or per incomplete key.**
Cartwright grouped by `(order_id, variant_id, stock)`, so N valid one-unit
orders against `stock = 1` were invisible. Medusa grouped reservations by
`inventory_item_id` only and compared against `max(stocked_quantity)` across
locations. WooCommerce only counted paid orders whose product was already
negative. Saleor used allocation rows correctly but ignored checkout
reservations.

**P1-2. Coupon reuse trusted platform counters on three platforms.**
Saleor read `discount_vouchercode.used`, Medusa read `promotion.used`, and
Bagisto read `cart_rule_coupons.times_used`. A race that increments the same
counter twice can still read "within limit"; a race that misses the counter
reads clean. WooCommerce and Cartwright already counted order rows.

**P1-3. Negative-stock coverage was uneven.**
Saleor checked only `warehouse_stock.quantity`; Medusa checked only the
`inventory_level` counters; Bagisto checked only `product_inventories`;
WooCommerce checked only the lookup table. Ledger/allocation/reservation rows
were not all checked.

**P1-4. Deadlock and lost-cart probes were not uniformly real DB evidence.**
Bagisto's `SHOW GLOBAL STATUS` did not conform to the file contract. Deadlock
counters are cumulative for the database instance, so a raw value is not a
per-run result without a baseline. Lost-cart checks existed only as a
diagnostic on one platform.

### P2

- No run baseline exists for the deadlock counters; the runner must record a
  before/after delta (or restart the DB).
- `duplicate_cart_lines` is not part of the verdict schema, so it is evidence
  for a human, not automatically a verdict.
- Historical seeded orders are included in whole-table counts. The snapshot
  reset between runs keeps this bounded, but a run without reset can carry
  previous rows forward.
- Saleor has no stock-movement ledger and Medusa has no stock-movement table;
  the allocation/reservation rows are the available ground truth.

## Fixes applied

Only `adapters/*/invariants.sql` was changed.

| Platform | Change |
|---|---|
| Cartwright | `oversold_orders` now aggregates live holds per variant (and per product for NULL-variant holds) with window sums, then counts the orders involved. `coupon_reuse` counts paid/capped order rows and never `used_count`. `duplicate_captures` also checks one provider payment id reused across orders. Added a `duplicate_cart_lines` diagnostic. |
| Saleor | `oversold_orders` compares `sum(allocation) + sum(active reservation)` per stock row against `warehouse_stock.quantity`, and counts the order/checkout keys involved. `coupon_reuse` counts distinct redeemed orders per voucher (from `order_order`, corroborated by `discount_orderdiscount`) against `usage_limit`/`single_use`; `vouchercode.used` is not read. `negative_stock` checks stock, allocation and reservation rows. Added a cart-line diagnostic. |
| Medusa | `oversold_orders` compares live reservations per `(inventory_item_id, location_id)` against that location's stock and maps them to order/line keys. `coupon_reuse` counts `order_promotion` rows per promotion against `"limit"`; `promotion.used` is not read. `duplicate_captures` uses `capture` rows and over-capture, not the missing `captured_amount`. `negative_stock` also checks reservation quantity. |
| Bagisto | `oversold_orders` is a product/SKU-level aggregate of sold quantity versus the seeded baseline (and negative stock). `duplicate_captures` no longer assumes a `capture`/`sale` type, and avoids an `ONLY_FULL_GROUP_BY` violation. `coupon_reuse` uses order coupon codes and the usage ledger, not `times_used`. `negative_stock` includes inventory indices. Deadlocks return `metric|value`. Cart diagnostic groups by SKU. |
| WooCommerce | `oversold_orders` aggregates live `wc_reserved_stock` holds per product/variation against stock and counts the holding orders, in addition to paid orders on negative stock. `coupon_reuse` counts real order-coupon rows on redeeming order statuses. `negative_stock` includes reserved-stock rows. The transaction-id duplicate probe is unchanged. |

## Coverage matrix

Confidence is for the SQL in `invariants.sql` (see
`docs/INVARIANT-CONTRACT.md`). `*` marks a query that is correct on paper but is
not the code the adapter executes.

| Platform | negative_stock | oversold_orders | duplicate_captures | coupon_reuse | deadlocks | lost cart | Runtime source |
|---|---|---|---|---|---|---|---|
| Cartwright | high | high | high | high | high (needs delta) | high (diagnostic) | `invariants.sql` |
| Saleor | high | high | high | high | high (needs delta) | high (diagnostic) | `invariants.sql` |
| Medusa | high | high | high | high | high (needs delta) | N/A (not emitted) | `invariants.sql` |
| Bagisto | high* | medium* | medium* | medium* | medium* | medium* | inline `adapter.js` (stale) |
| WooCommerce | high | medium | high | high | medium | N/A (session cart) | `invariants.sql` |

Notes:

- Bagisto is `medium` rather than `high` because the baseline table is
  adapter-owned instrumentation, the transaction-type semantics are vendor
  specific, and the adapter still executes the old inline copy.
- WooCommerce oversell is `medium`: the reserved-stock table and status filter
  are verified in Woo source, but a live run must confirm HPOS/table-prefix
  behaviour.
- Deadlocks are `high`/`medium` as counters, but only a baseline delta is
  meaningful.
- Medusa has no lost-cart probe; WooCommerce carts are session-based, so no DB
  row exists to inspect.

## Tests and validation

### Static schema validation

Every table and column used by the final queries was checked against the
sources listed at the top. Two concrete corrections came out of this:
`order_order.id` (not `order_id`) for Saleor coupon redemptions, and
`capture`/`payment.amount` (not `payment.captured_amount`) for Medusa.

### Syntax parsing

All five files parse with `sqlglot` in the platform dialect (`postgres` for
Cartwright/Saleor/Medusa, `mysql` for Bagisto/WooCommerce). WooCommerce blocks
were extracted with the same `-- @invariant ... ;` marker the adapter uses.

### Executable fixture self-test

The queries were transpiled to SQLite and executed against synthetic tables in
memory. Each platform was tested in three states:

1. clean seed -> every canonical metric is `0`;
2. oversold state (stock reduced to 1, two live holds/allocations/orders) ->
   `oversold_orders > 0`;
3. duplicate capture and coupon reuse -> the matching metric is `> 0`.

Result: all platforms passed (`ALL OK`), including the aggregate case where
each individual order is valid. The test used `sqlglot` 30.41.0 installed under
`/tmp` (a development-only dependency, not added to the repo):

```bash
python3 -m pip install --quiet --target /tmp/sqlglot sqlglot
PYTHONPATH=/tmp/sqlglot python3 /tmp/invariant_selftest.py
```

The test script is intentionally not committed: this task allows changes only
to `invariants.sql` and the two new docs. The assertions it makes are:

- Cartwright: clean `0`; two active holds on `stock=1` -> `oversold_orders=2`;
  two applied captures on one payment -> `duplicate_captures=2`; two paid orders
  on a limit-1 coupon -> `coupon_reuse=1`; negative variant stock ->
  `negative_stock=1`; two cart lines for one SKU -> `duplicate_cart_lines=1`.
- Saleor: clean `0`; two allocations (or two reservations) on `stock=1` ->
  `oversold_orders=2`; two transaction items on one PSP -> `2`; two orders on a
  single-use voucher -> `1`; negative stock -> `1`.
- Medusa: clean `0`; two reservations on `stock=1` -> `2`; two captures on one
  payment -> `1`; two orders linked to a limit-1 promotion -> `1`; negative
  stock -> `1`.
- Bagisto: clean `0` for every metric; sold quantity above baseline -> `1`;
  duplicate invoice/transaction/over-capture -> `3`; two orders on a limit-1
  coupon -> `1`; negative inventory -> `1`.
- WooCommerce: clean `0` for every metric; two reservations on `stock=1` ->
  `2`; two orders sharing a transaction id -> `1`; two orders on a limit-1
  coupon -> `1`; negative stock -> `1`.

### Manual verification against the real database

Because the self-test uses transpilation, the exact live check is still a
transaction that inserts one synthetic violation, runs the invariant file, and
rolls back. PostgreSQL example (Cartwright/Saleor/Medusa use the same shape):

```bash
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f adapters/<platform>/invariants.sql
# then, in a transaction:
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 <<'SQL'
BEGIN;
-- reduce one variant/stock row to 1 and create two holds for two existing orders
UPDATE products_productvariant SET stock = 1 WHERE id = (SELECT min(id) FROM products_productvariant);
INSERT INTO products_stockreservation
  (quantity, status, expires_at, created_at, updated_at, order_id, product_id, variant_id)
SELECT 1, 'active', now() + interval '1 hour', now(), now(), o.id,
       (SELECT product_id FROM products_productvariant WHERE id = (SELECT min(id) FROM products_productvariant)),
       (SELECT min(id) FROM products_productvariant)
FROM (SELECT id FROM orders_order LIMIT 2) o;
\i adapters/cartwright/invariants.sql
ROLLBACK;
SQL
```

MySQL example (Bagisto/WooCommerce):

```bash
mysql --table "$MYSQL_DATABASE" < adapters/<platform>/invariants.sql
mysql "$MYSQL_DATABASE" <<'SQL'
START TRANSACTION;
UPDATE wp_wc_product_meta_lookup SET stock_quantity = 1 WHERE product_id = 1;
INSERT INTO wp_wc_reserved_stock (order_id, product_id, stock_quantity, timestamp, expires)
VALUES (1, 1, 1, NOW(), NOW() + INTERVAL 1 HOUR),
       (2, 1, 1, NOW(), NOW() + INTERVAL 1 HOUR);
SOURCE adapters/woocommerce/invariants.sql;
ROLLBACK;
```

(The Bagisto caveat applies: its adapter ignores the file at runtime.)

## Changed files

- `adapters/cartwright/invariants.sql`
- `adapters/saleor/invariants.sql`
- `adapters/medusa/invariants.sql`
- `adapters/bagisto/invariants.sql`
- `adapters/woocommerce/invariants.sql`
- `docs/INVARIANT-CONTRACT.md` (new)
- `docs/INVARIANT-AUDIT.md` (new)

No harness, runner, compose, tuning, fixture or other adapter file was modified.

## Remaining blind spots

1. **Bagisto runtime**: the adapter still executes its inline copy. Until that
   is changed (outside this task's scope), Bagisto's measured counters remain
   the old ones.
2. **No live execution**: no database was started, so table/column validation is
   static and the self-test is a transpiled simulation.
3. **Deadlock counters** are cumulative. Without a runner baseline, the verdict
   carries a lifetime number, not a per-step delta.
4. **Post-capture oversell**: Cartwright's active-hold aggregate catches the
   in-flight race and negative final stock catches the other half, but a
   committed sale that was clamped to zero without a negative row or an
   outstanding hold is not provable from these probes alone.
5. **Coupon edge cases**: Saleor counts `order_order.voucher_id`; an order that
   kept only `voucher_code` after a voucher delete is not counted. Bagisto reads
   `orders.coupon_code`; a redemption recorded only in the usage ledger is
   counted there instead.
6. **Medusa link table**: `order_promotion` columns are taken from the
   link-module definition; a live `\d order_promotion` check is still pending.
7. **WooCommerce lost cart**: carts are session-based, so there is no database
   row to inspect; only the reserved-stock and order tables are probed. Even on
   the SQL-backed carts, the diagnostic catches duplicate lines, not a lost
   update that leaves one line with a lower quantity (that needs a mutation
   log).
8. **Historical data**: counters are whole-table. A run that skips the snapshot
   reset can inherit previous orders, captures or coupon uses.
