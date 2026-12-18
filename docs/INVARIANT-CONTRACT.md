# Invariant contract

Date: 2026-12-17
Status: shared contract for `adapters/*/invariants.sql` and the canonical
invariant counters built by `harness/src/verdict.js`.

This document defines what each canonical invariant means, which database
evidence is acceptable, and when `N/A` is honest. It does not define platform
tuning or performance SLOs; see `docs/FAIRNESS.md` and `docs/RUNNER.md`.

## Output shape

PostgreSQL adapters (Cartwright, Saleor, Medusa) run one SQL file that returns
one row per metric:

```
metric|value
```

MySQL adapters (Bagisto, WooCommerce) run one scalar statement per metric. The
adapter maps the scalar onto the canonical name. The canonical keys are:

- `negative_stock`
- `oversold_orders`
- `duplicate_captures`
- `coupon_reuse`
- `deadlocks` (optional in the verdict schema)

Every value is a non-negative integer. A value of `0` means "the evidence I can
see shows no violation", not "the platform is proven correct". Non-canonical
diagnostic rows (for example `duplicate_cart_lines`) may be emitted, but the
verdict builder drops them.

## Ground-truth rule

An invariant must be computed from **rows that represent what happened**, never
from a cached status flag or a platform-maintained counter that the same buggy
code path updates. Acceptable evidence is:

- on-hand stock rows, reservation/allocation rows, stock-movement or ledger
  rows, order lines, order rows, payment/capture transaction rows, and coupon
  usage/redemption rows;
- a baseline captured by the adapter before load, when the platform exposes no
  other "initial stock" value.

Not acceptable as the sole evidence:

- `paid = true`, `in_stock = true`, `used_count`, `used`, `times_used`,
  `quantity_allocated` as a cached counter, or any other denormalised aggregate
  that the code under test writes.

A counter may be used as a **cross-check** or as a fallback only when the
platform has no row-level evidence and the report says so. It must never be the
only reason an invariant reads `0`.

## Definitions

### negative_stock

**Semantics:** no authoritative on-hand stock row and no stock-bearing ledger
row is below zero.

**Acceptable evidence:** stock/on-hand columns (per product, variant, SKU,
warehouse or inventory source), stock-movement `stock_after`/delta rows,
allocation/reservation quantities, and inventory indices. Count the offending
rows.

**Not acceptable:** reading only a cached `stock_status` string.

**Acceptable N/A:** the platform exposes no readable stock table at all, or the
adapter has no SQL access to it (declared in `capabilities.json`).

### oversold_orders

**Semantics:** aggregate demand for one stock-keeping key exceeds the stock
that key actually has. Demand is paid quantity, reserved quantity, or both.
The comparison is always **per product/variant/SKU (and per location where the
platform stocks separately)**, then the affected order/line keys are counted.

**Acceptable evidence:** sum of active reservations/allocations per stock row
versus on-hand quantity; sum of paid order-item quantity per variant versus a
baseline or the stock-movement ledger; final on-hand stock `< 0`.

**Not acceptable:** grouping by `order_id` (or one row per order) before the
comparison. N valid orders of one unit each against `stock = 1` are invisible
that way.

**Acceptable N/A:** the platform has no reservation, allocation, order-item or
stock row to compare (declared capability gap).

### duplicate_captures

**Semantics:** one economic capture happened more than once for the same
order/payment, or one provider reference was reused, or the captured amount
exceeds the authorised amount.

**Acceptable evidence:** more than one effective capture/transaction row per
order or payment; more than one order sharing one provider/PSP/transaction id;
sum of capture rows greater than the payment amount.

**Not acceptable:** a single `paid`/`captured` boolean, or a single status
column, with no transaction rows.

**Acceptable N/A:** the platform has no payment capability, or exposes no
capture/transaction table to SQL (declared).

### coupon_reuse

**Semantics:** actual redemptions of one coupon/voucher/promotion exceed its
usage limit (single-use means limit 1).

**Acceptable evidence:** order rows that redeemed the coupon, order-discount
rows, or a coupon-usage ledger, counted **per coupon** (distinct orders or
ledger uses). For a single-use coupon, more than one distinct customer/order is
also a violation.

**Not acceptable:** `coupon.used_count`, `promotion.used`, `vouchercode.used`,
`cart_rule_coupons.times_used`, or an equivalent cached counter.

**Acceptable N/A:** the platform has no coupon/promotion feature, or the SQL
account cannot read the coupon or order tables (declared).

### deadlocks

**Semantics:** the database deadlock counter did not increase during the
measured step.

**Acceptable evidence:** the engine's cumulative deadlock counter
(`pg_stat_database.deadlocks`, `Innodb_deadlocks`, ...). Because it is
cumulative for the instance lifetime, the report must be a **delta against a
baseline** taken before the step (or the database must be restarted).

**Acceptable N/A:** the engine exposes no deadlock counter, or
`performance_schema` is disabled.

### lost cart updates (diagnostic)

**Semantics:** a cart does not hold two lines for the same SKU/variant, and no
line was silently lost or duplicated under concurrent mutation.

**Acceptable evidence:** duplicate `(cart, product, variant)` rows, or a cart
line count/quantity that contradicts the mutation log. This is a diagnostic
row, not part of the canonical verdict.

**Acceptable N/A:** the platform keeps carts in a session/cache with no
database rows to inspect (declare it) or has no cart feature.

## N/A rules

`N/A` is acceptable only for one of these reasons, and the reason must be
recorded in `capabilities.json` and the audit:

1. the platform has no such feature (no coupons, no payments, no cart);
2. the feature exists but exposes no row-level evidence, and the adapter has
   no SQL access (documented capability gap);
3. the database engine exposes no such counter.

`N/A` is **not** acceptable for: a query error, a missing table that the
platform actually has, a permission problem that the runner could fix, or "the
SQL is hard".

## Confidence labels

- **high** - table and column names verified against the pinned platform
  schema/source, the query aggregates the right key, and a synthetic violation
  returns nonzero while the clean state returns zero.
- **medium** - names are verified but a semantic detail (status values,
  historical rows, counter window) still needs a live check.
- **low** - the query is plausible but the adapter or runner does not execute
  it, or the schema could not be verified.
- **N/A** - no applicable evidence exists, with one of the reasons above.
