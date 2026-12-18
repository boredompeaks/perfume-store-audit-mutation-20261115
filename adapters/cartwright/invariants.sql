-- commerce-bench canonical invariant probes for Cartwright 0.1.0.
--
-- Output is one row per metric:  metric|value
-- The adapter runs this file with:
--   psql -X -q -A -t -F '|' -v ON_ERROR_STOP=1 -f invariants.sql
-- and maps the rows onto the verdict schema keys:
--   negative_stock, oversold_orders, duplicate_captures, coupon_reuse, deadlocks
--
-- Table names are Cartwright's Django defaults (verified against the pinned
-- snapshot schema, not guessed):
--   products_products          Product (legacy stock + safety_stock)
--   products_productvariant    ProductVariant (the post-flip stock authority)
--   products_stockmovement     StockMovement (append-only inventory ledger)
--   products_stockreservation  StockReservation (active holds gate ATS)
--   cart_cartitem              CartItem (one row per cart/product/variant)
--   orders_order               Order (coupon_id, status, payment_status, paid_at)
--   orders_coupon              Coupon (usage_limit; used_count is NOT trusted)
--   orders_paymentevent        PaymentEvent (gateway deliveries, outcome)
--   pg_stat_database           PostgreSQL deadlock counter
--
-- Notes:
-- * deadlocks is cumulative for the PostgreSQL instance lifetime. A snapshot
--   restore does not reset it; the runner must record a baseline and report the
--   delta, or restart the database when per-run deadlock counts matter.
-- * oversold_orders aggregates live holds per variant (and per product for
--   legacy NULL-variant holds) and only then compares them with on-hand stock.
--   Per-order grouping is deliberately not used: N valid orders of 1 unit each
--   against stock=1 are only visible in the aggregate.
-- * coupon_reuse counts real order redemptions, never orders_coupon.used_count.
-- * duplicate_captures counts surplus applied capture events per order and per
--   gateway payment id, plus one provider reference reused by several orders.
-- * duplicate_cart_lines is a diagnostic for the concurrent-cart race. The
--   verdict schema only consumes the five canonical metrics above.

WITH live_holds AS (
    SELECT order_id, product_id, variant_id, quantity
    FROM products_stockreservation
    WHERE status = 'active' AND expires_at > now()
),
scored_holds AS (
    SELECT
        l.order_id,
        l.variant_id,
        sum(l.quantity) OVER (PARTITION BY l.variant_id) AS variant_reserved,
        v.stock AS variant_stock,
        sum(l.quantity) OVER (PARTITION BY l.product_id) AS product_reserved,
        p.stock AS product_stock
    FROM live_holds l
    JOIN products_products p ON p.id = l.product_id
    LEFT JOIN products_productvariant v ON v.id = l.variant_id
),
metrics AS (
    -- Physical stock must never be negative. The columns are guarded by CHECK
    -- constraints today, so this also catches a future schema/constraint change
    -- and an inconsistent append-only ledger row.
    SELECT 'negative_stock' AS metric,
           (
               (SELECT count(*) FROM products_products WHERE stock < 0)
               + (SELECT count(*) FROM products_productvariant WHERE stock < 0)
               + (SELECT count(*) FROM products_stockmovement WHERE stock_after < 0)
           )::bigint AS value

    UNION ALL

    -- Aggregate live holds per variant (or per product for legacy NULL holds)
    -- and compare with on-hand stock. Count the distinct orders that are part
    -- of an oversold key.
    SELECT 'oversold_orders',
           count(DISTINCT order_id)::bigint
    FROM scored_holds
    WHERE (variant_id IS NOT NULL AND variant_reserved > variant_stock)
       OR (variant_id IS NULL AND product_reserved > product_stock)

    UNION ALL

    -- More than one effective capture per order, per gateway payment id, or a
    -- single provider reference attached to several orders.
    SELECT 'duplicate_captures',
           (
               COALESCE((
                   SELECT sum(GREATEST(n - 1, 0))
                   FROM (
                       SELECT order_id, count(*) AS n
                       FROM orders_paymentevent
                       WHERE order_id IS NOT NULL
                         AND event_type LIKE '%captur%'
                         AND outcome = 'applied'
                       GROUP BY order_id
                   ) per_order
               ), 0)
               +
               COALESCE((
                   SELECT sum(GREATEST(n - 1, 0))
                   FROM (
                       SELECT gateway_payment_id, count(*) AS n
                       FROM orders_paymentevent
                       WHERE gateway_payment_id <> ''
                         AND event_type LIKE '%captur%'
                         AND outcome = 'applied'
                       GROUP BY gateway_payment_id
                   ) per_payment
               ), 0)
               +
               COALESCE((
                   SELECT sum(GREATEST(n - 1, 0))
                   FROM (
                       SELECT razorpay_payment_id, count(*) AS n
                       FROM orders_order
                       WHERE razorpay_payment_id IS NOT NULL AND razorpay_payment_id <> ''
                       GROUP BY razorpay_payment_id
                   ) per_order_payment
               ), 0)
           )::bigint

    UNION ALL

    -- Redemptions beyond a coupon's usage limit (single-use => limit 1), from
    -- actual order rows. used_count is a platform counter and is not read.
    SELECT 'coupon_reuse',
           COALESCE(sum(GREATEST(redemptions - c.usage_limit, 0)), 0)::bigint
    FROM (
        SELECT coupon_id, count(*) AS redemptions
        FROM orders_order
        WHERE coupon_id IS NOT NULL
          AND status <> 'cancelled'
          AND (paid_at IS NOT NULL OR coupon_capped_at IS NOT NULL)
        GROUP BY coupon_id
    ) used
    JOIN orders_coupon c ON c.id = used.coupon_id
    WHERE c.usage_limit IS NOT NULL

    UNION ALL

    -- PostgreSQL deadlock counter for the benchmark database.
    SELECT 'deadlocks',
           COALESCE(deadlocks, 0)::bigint
    FROM pg_stat_database
    WHERE datname = current_database()

    UNION ALL

    -- Diagnostic only: a cart must not hold two lines for the same SKU.
    SELECT 'duplicate_cart_lines',
           count(*)::bigint
    FROM (
        SELECT cart_id, product_id, variant_id
        FROM cart_cartitem
        GROUP BY cart_id, product_id, variant_id
        HAVING count(*) > 1
    ) duplicated
)
SELECT metric, value
FROM metrics
ORDER BY metric;
