-- WooCommerce invariant counters for commerce-bench.
--
-- Assumes HPOS is enabled (the seed does this explicitly) and that the
-- benchmark starts from a snapshot, so no time window is needed: every
-- row is either seeded history or created by the current run.
--
-- {{prefix}} is replaced by the adapter with ctx.tablePrefix (default wp_).
-- Each block returns exactly one scalar row named n.
--
-- Table/column names are WooCommerce/WP core (HPOS):
--   wc_product_meta_lookup   (product_id, sku, stock_quantity)
--   wc_order_product_lookup  (order_id, product_id, variation_id, product_qty)
--   wc_reserved_stock        (order_id, product_id, stock_quantity, expires)
--   wc_orders                (id, status)
--   wc_orders_meta           (order_id, meta_key, meta_value)
--   wc_order_coupon_lookup   (order_id, coupon_id)
--   posts / postmeta         (shop_coupon, _usage_limit)
--
-- Canonical counters map to verdict.schema.json:
--   negative_stock, oversold_orders, duplicate_captures, coupon_reuse
-- deadlocks is optional in the schema.

-- @invariant negative_stock
SELECT (SELECT COUNT(*) FROM {{prefix}}wc_product_meta_lookup WHERE stock_quantity < 0)
     + (SELECT COUNT(*) FROM {{prefix}}wc_reserved_stock WHERE stock_quantity < 0) AS n;

-- @invariant oversold_orders
-- (a) live stock holds exceed on-hand stock for a product/variation, counted by
--     the orders holding them
-- (b) paid orders whose product is now negative.
SELECT COUNT(*) AS n
FROM (
    SELECT DISTINCT CONCAT('order:', r.order_id) AS k
    FROM {{prefix}}wc_reserved_stock r
    JOIN {{prefix}}wc_product_meta_lookup pml ON pml.product_id = r.product_id
    JOIN {{prefix}}wc_orders o ON o.id = r.order_id
    WHERE r.expires > NOW()
      AND r.stock_quantity > 0
      AND pml.stock_quantity IS NOT NULL
      AND o.status NOT IN ('wc-cancelled', 'wc-refunded', 'wc-trash')
      AND (
          SELECT COALESCE(SUM(r2.stock_quantity), 0)
          FROM {{prefix}}wc_reserved_stock r2
          JOIN {{prefix}}wc_orders o2 ON o2.id = r2.order_id
          WHERE r2.product_id = r.product_id
            AND r2.expires > NOW()
            AND o2.status NOT IN ('wc-cancelled', 'wc-refunded', 'wc-trash')
      ) > pml.stock_quantity
    UNION
    SELECT DISTINCT CONCAT('paid:', opl.order_id) AS k
    FROM {{prefix}}wc_order_product_lookup opl
    JOIN {{prefix}}wc_product_meta_lookup pml
      ON pml.product_id = COALESCE(NULLIF(opl.variation_id, 0), opl.product_id)
    JOIN {{prefix}}wc_orders o ON o.id = opl.order_id
    WHERE pml.stock_quantity < 0
      AND o.status IN ('wc-processing', 'wc-completed')
) oversold;

-- @invariant duplicate_captures
-- (a) paid orders sharing one provider transaction id (webhook replay)
-- (b) an order carrying more than one transaction-id meta row
SELECT (
  SELECT COALESCE(SUM(d.n - 1), 0)
  FROM (
    SELECT om.meta_value AS txn, COUNT(DISTINCT om.order_id) AS n
    FROM {{prefix}}wc_orders_meta om
    JOIN {{prefix}}wc_orders o ON o.id = om.order_id
    WHERE om.meta_key = '_transaction_id'
      AND om.meta_value <> ''
      AND o.status IN ('wc-processing', 'wc-completed')
    GROUP BY om.meta_value
    HAVING n > 1
  ) d
) + (
  SELECT COALESCE(SUM(m.c - 1), 0)
  FROM (
    SELECT order_id, COUNT(*) AS c
    FROM {{prefix}}wc_orders_meta
    WHERE meta_key = '_transaction_id' AND meta_value <> ''
    GROUP BY order_id
    HAVING c > 1
  ) m
) AS n;

-- @invariant coupon_reuse
-- Real order-coupon rows beyond a coupon's usage_limit (single-use included).
-- The `_usage_count` platform counter is deliberately not read.
SELECT COALESCE(SUM(GREATEST(u.n - l.lim, 0)), 0) AS n
FROM (
  SELECT cl.coupon_id, COUNT(DISTINCT cl.order_id) AS n
  FROM {{prefix}}wc_order_coupon_lookup cl
  JOIN {{prefix}}wc_orders o ON o.id = cl.order_id
  WHERE o.status NOT IN ('wc-cancelled', 'wc-refunded', 'wc-failed', 'wc-trash')
  GROUP BY cl.coupon_id
) u
JOIN (
  SELECT p.ID AS coupon_id,
         CAST(COALESCE(NULLIF(pm.meta_value, ''), '0') AS SIGNED) AS lim
  FROM {{prefix}}posts p
  LEFT JOIN {{prefix}}postmeta pm
    ON pm.post_id = p.ID AND pm.meta_key = '_usage_limit'
  WHERE p.post_type = 'shop_coupon'
) l ON l.coupon_id = u.coupon_id
WHERE l.lim > 0 AND u.n > l.lim;

-- @invariant deadlocks
SELECT CAST(VARIABLE_VALUE AS SIGNED) AS n
FROM performance_schema.global_status
WHERE VARIABLE_NAME = 'Innodb_deadlocks';
