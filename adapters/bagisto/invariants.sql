-- Canonical correctness invariants for Bagisto (MySQL 8.0 compatible).
-- Run after a load step, before reset. Each statement returns one row named like
-- the verdict.json field (schemas/verdict.schema.json):  metric | value
--
-- Table/column names were checked against the pinned Bagisto v2.5.2 migrations:
--   product_inventories          (qty, product_id, inventory_source_id)
--   product_inventory_indices    (qty, product_id, channel_id)
--   order_items                  (order_id, product_id, qty_ordered,
--                                 qty_canceled, qty_refunded)
--   orders                       (id, status, created_at, coupon_code, grand_total)
--   order_transactions           (order_id, invoice_id, transaction_id, type, amount)
--   cart_rule_coupons            (code, usage_limit, times_used)
--   cart_rule_coupon_usage       (cart_rule_coupon_id, customer_id, times_used)
--   cart_items                   (cart_id, sku, product_id, quantity)
--
-- Notes
-- -----
-- * bench_baseline_stock is adapter-owned measurement instrumentation, created by
--   fixtures/BenchDatasetSeeder.php (product_id, qty, captured_at). It is not part
--   of Bagisto and does not change platform behaviour.
-- * orders created by the benchmark are the ones with created_at >= baseline.
-- * Bagisto has no append-only stock-movement ledger. The stock-bearing rows are
--   product_inventories and product_inventory_indices; order_items is the sold
--   quantity ledger.
-- * cart_rule_coupons.times_used is a platform counter and is NOT read.

-- 1. negative_stock: any stock-bearing row below zero.
SELECT 'negative_stock' AS metric,
       (SELECT COUNT(*) FROM product_inventories WHERE qty < 0)
     + (SELECT COUNT(*) FROM product_inventory_indices WHERE qty < 0) AS value;

-- 2. oversold_orders: orders created after the baseline whose product has
--    negative on-hand stock, or whose aggregate sold quantity exceeds the
--    known initial (baseline) stock for that product/SKU.
WITH baseline AS (
    SELECT MIN(captured_at) AS ts FROM bench_baseline_stock
),
sales AS (
    SELECT oi.product_id,
           SUM(oi.qty_ordered
               - COALESCE(oi.qty_canceled, 0)
               - COALESCE(oi.qty_refunded, 0)) AS sold
    FROM order_items oi
    JOIN orders o ON o.id = oi.order_id
    CROSS JOIN baseline b
    WHERE o.created_at >= b.ts
    GROUP BY oi.product_id
),
oversold_products AS (
    SELECT s.product_id
    FROM sales s
    JOIN bench_baseline_stock bs ON bs.product_id = s.product_id
    WHERE s.sold > bs.qty
    UNION
    SELECT DISTINCT pi.product_id
    FROM product_inventories pi
    WHERE pi.qty < 0
)
SELECT 'oversold_orders' AS metric,
       COUNT(DISTINCT oi.order_id) AS value
FROM order_items oi
JOIN orders o ON o.id = oi.order_id
JOIN oversold_products op ON op.product_id = oi.product_id
CROSS JOIN baseline b
WHERE o.created_at >= b.ts;

-- 3. duplicate_captures: the same invoice captured twice, the same gateway
--    transaction id recorded twice, or an order whose transactions exceed its
--    grand total. Bagisto's transaction type is the payment method (for example
--    cashondelivery), not a literal 'capture'/'sale'.
SELECT 'duplicate_captures' AS metric,
       (SELECT COALESCE(SUM(n - 1), 0)
          FROM (SELECT invoice_id, COUNT(*) AS n
                  FROM order_transactions
                 WHERE invoice_id IS NOT NULL
                 GROUP BY invoice_id) i)
     + (SELECT COALESCE(SUM(n - 1), 0)
          FROM (SELECT transaction_id, COUNT(*) AS n
                  FROM order_transactions
                 WHERE transaction_id IS NOT NULL AND transaction_id <> ''
                 GROUP BY transaction_id) t)
     + (SELECT COUNT(*)
          FROM (SELECT ot.order_id
                  FROM order_transactions ot
                  JOIN orders o ON o.id = ot.order_id
                 GROUP BY ot.order_id, o.grand_total
                HAVING SUM(ot.amount) > o.grand_total) over_captured) AS value;

-- 4. coupon_reuse: a coupon redeemed by more orders than its limit, or the
--    usage ledger exceeding the limit, or a single-use coupon used by more
--    than one customer. usage_limit = 0 means unlimited in Bagisto.
SELECT 'coupon_reuse' AS metric, COUNT(*) AS value
FROM (
    SELECT c.id
    FROM cart_rule_coupons c
    LEFT JOIN (
        SELECT coupon_code, COUNT(DISTINCT id) AS order_uses
        FROM orders
        WHERE coupon_code IS NOT NULL AND coupon_code <> ''
          AND status NOT IN ('canceled', 'closed')
        GROUP BY coupon_code
    ) o ON o.coupon_code = c.code
    LEFT JOIN (
        SELECT cart_rule_coupon_id,
               SUM(times_used) AS ledger_uses,
               COUNT(DISTINCT customer_id) AS customers
        FROM cart_rule_coupon_usage
        GROUP BY cart_rule_coupon_id
    ) u ON u.cart_rule_coupon_id = c.id
    WHERE c.usage_limit > 0
      AND (
          COALESCE(o.order_uses, 0) > c.usage_limit
          OR COALESCE(u.ledger_uses, 0) > c.usage_limit
          OR (c.usage_limit = 1 AND COALESCE(u.customers, 0) > 1)
      )
) over_used;

-- 5. deadlocks: cumulative InnoDB deadlock counter (report the delta across a step).
SELECT 'deadlocks' AS metric,
       CAST(VARIABLE_VALUE AS SIGNED) AS value
FROM performance_schema.global_status
WHERE VARIABLE_NAME = 'Innodb_deadlocks';

-- 6. Lost-update / duplicate-line diagnostic for concurrent cart mutations:
--    a cart must not hold two lines for the same SKU.
SELECT 'duplicate_cart_lines' AS metric, COUNT(*) AS value
FROM (
    SELECT cart_id, sku, COUNT(*) AS c
    FROM cart_items
    GROUP BY cart_id, sku
    HAVING c > 1
) x;
