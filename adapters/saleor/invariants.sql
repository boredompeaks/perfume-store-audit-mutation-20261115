-- commerce-bench canonical invariant probes for Saleor 3.23.x.
--
-- Output is one row per metric:  metric|value
-- The adapter runs this file with:
--   psql -X -q -A -t -F '|' -v ON_ERROR_STOP=1 -f invariants.sql
-- and maps the rows onto the verdict schema keys:
--   negative_stock, oversold_orders, duplicate_captures, coupon_reuse, deadlocks
--
-- Table names are Saleor's Django defaults (verified against the pinned
-- saleor/warehouse, saleor/order, saleor/payment, saleor/discount and
-- saleor/checkout models for 3.23.55):
--   warehouse_stock            Stock (quantity, quantity_allocated)
--   warehouse_allocation       Allocation (order_line_id, stock_id, quantity_allocated)
--   warehouse_reservation      Reservation (checkout_line_id, stock_id, quantity_reserved)
--   order_orderline            OrderLine
--   order_order                Order (voucher_id, voucher_code, status)
--   checkout_checkoutline      CheckoutLine
--   payment_transactionitem    TransactionItem (psp_reference, charged_value)
--   discount_voucher           Voucher (single_use, usage_limit)
--   discount_vouchercode       VoucherCode (code, used - NOT trusted)
--   pg_stat_database           PostgreSQL deadlock counter
--
-- Notes:
-- * deadlocks is cumulative for the PostgreSQL instance lifetime. It is not
--   reset by a snapshot restore; the runner must record a baseline and report
--   the delta, or restart the database between runs.
-- * oversold_orders aggregates real allocation and reservation rows per stock
--   row (variant x warehouse) before comparing them with physical quantity.
--   It never reads Stock.quantity_allocated as the authority.
-- * coupon_reuse counts distinct orders that actually redeemed a voucher, from
--   order_order rows. discount_vouchercode.used is a platform counter and is
--   not read.
-- * duplicate_captures counts surplus charged transaction items per order and
--   per PSP reference. It measures effective duplicate captures.
-- * duplicate_cart_lines is a diagnostic for the concurrent-cart race. The
--   verdict schema only consumes the five canonical metrics above.

WITH stock_usage AS (
    SELECT s.id,
           s.quantity,
           COALESCE(a.allocated, 0) AS allocated,
           COALESCE(r.reserved, 0) AS reserved
    FROM warehouse_stock s
    LEFT JOIN (
        SELECT stock_id, sum(quantity_allocated) AS allocated
        FROM warehouse_allocation
        GROUP BY stock_id
    ) a ON a.stock_id = s.id
    LEFT JOIN (
        SELECT stock_id, sum(quantity_reserved) AS reserved
        FROM warehouse_reservation
        WHERE reserved_until > now()
        GROUP BY stock_id
    ) r ON r.stock_id = s.id
),
oversold_stocks AS (
    SELECT id
    FROM stock_usage
    WHERE allocated + reserved > quantity
       OR quantity < 0
),
metrics AS (
    -- Physical stock and every stock-bearing row must never be negative.
    SELECT 'negative_stock' AS metric,
           (
               (SELECT count(*) FROM warehouse_stock WHERE quantity < 0 OR quantity_allocated < 0)
               + (SELECT count(*) FROM warehouse_allocation WHERE quantity_allocated < 0)
               + (SELECT count(*) FROM warehouse_reservation WHERE quantity_reserved < 0)
           )::bigint AS value

    UNION ALL

    -- Distinct order / checkout keys backed by an oversold stock row.
    SELECT 'oversold_orders',
           count(*)::bigint
    FROM (
        SELECT DISTINCT 'order:' || ol.order_id::text AS oversold_key
        FROM warehouse_allocation a
        JOIN order_orderline ol ON ol.id = a.order_line_id
        WHERE a.stock_id IN (SELECT id FROM oversold_stocks)
          AND a.quantity_allocated > 0
        UNION
        SELECT DISTINCT 'checkout:' || r.checkout_line_id::text AS oversold_key
        FROM warehouse_reservation r
        WHERE r.stock_id IN (SELECT id FROM oversold_stocks)
          AND r.reserved_until > now()
          AND r.quantity_reserved > 0
    ) oversold_keys

    UNION ALL

    -- More than one effective capture per order, or per PSP reference.
    SELECT 'duplicate_captures',
           (
               COALESCE((
                   SELECT sum(GREATEST(n - 1, 0))
                   FROM (
                       SELECT order_id, count(*) AS n
                       FROM payment_transactionitem
                       WHERE order_id IS NOT NULL AND charged_value > 0
                       GROUP BY order_id
                   ) per_order
               ), 0)
               +
               COALESCE((
                   SELECT sum(GREATEST(n - 1, 0))
                   FROM (
                       SELECT psp_reference, count(*) AS n
                       FROM payment_transactionitem
                       WHERE psp_reference IS NOT NULL AND psp_reference <> '' AND charged_value > 0
                       GROUP BY psp_reference
                   ) per_psp
               ), 0)
           )::bigint

    UNION ALL

    -- Actual order redemptions beyond a voucher's usage limit
    -- (single-use => limit 1). VoucherCode.used is deliberately not read.
    SELECT 'coupon_reuse',
           COALESCE(sum(GREATEST(used - allowed, 0)), 0)::bigint
    FROM (
        SELECT u.used,
               CASE WHEN v.single_use THEN 1 ELSE v.usage_limit END AS allowed
        FROM (
            SELECT voucher_id, count(DISTINCT order_id) AS used
            FROM (
                SELECT voucher_id, id AS order_id
                FROM order_order
                WHERE voucher_id IS NOT NULL
                  AND status NOT IN ('draft', 'canceled', 'expired')
                UNION
                SELECT d.voucher_id, d.order_id
                FROM discount_orderdiscount d
                JOIN order_order o ON o.id = d.order_id
                WHERE d.voucher_id IS NOT NULL
                  AND d.order_id IS NOT NULL
                  AND o.status NOT IN ('draft', 'canceled', 'expired')
            ) redeemed
            GROUP BY voucher_id
        ) u
        JOIN discount_voucher v ON v.id = u.voucher_id
        WHERE v.single_use OR v.usage_limit IS NOT NULL
    ) voucher_usage

    UNION ALL

    -- PostgreSQL deadlock counter for the benchmark database.
    SELECT 'deadlocks',
           COALESCE(deadlocks, 0)::bigint
    FROM pg_stat_database
    WHERE datname = current_database()

    UNION ALL

    -- Diagnostic only: one line per (checkout, variant) is expected.
    SELECT 'duplicate_cart_lines',
           count(*)::bigint
    FROM (
        SELECT checkout_id, variant_id
        FROM checkout_checkoutline
        GROUP BY checkout_id, variant_id
        HAVING count(*) > 1
    ) duplicated
)
SELECT metric, value
FROM metrics
ORDER BY metric;
