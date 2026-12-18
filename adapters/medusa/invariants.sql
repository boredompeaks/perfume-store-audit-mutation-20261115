-- Canonical invariant counters for Medusa 2.24 (PostgreSQL).
--
-- Output contract: one row per metric with columns (metric, value).
-- adapter.js invariants() normalizes these rows into:
--   { negative_stock, oversold_orders, duplicate_captures, coupon_reuse, deadlocks }
--
-- Table/column names were checked against the pinned v2.24.3 module snapshots:
--   inventory_level     (inventory_item_id, location_id, stocked_quantity,
--                        reserved_quantity, deleted_at)
--   reservation_item    (inventory_item_id, location_id, line_item_id,
--                        quantity, deleted_at)
--   order_line_item     (id)
--   order_item          (item_id -> order_line_item.id, order_id)
--   capture             (payment_id, amount, deleted_at)
--   payment             (amount, deleted_at)
--   promotion           (code, "limit", used, deleted_at)
--   order_promotion     (order_id, promotion_id)   [link module]
--   "order"             (id, canceled_at, deleted_at)
--   pg_stat_database    (deadlocks)
--
-- Intent:
--   negative_stock     stock or reservation rows below zero
--   oversold_orders    inventory items whose live reservations exceed stock,
--                      counted by the affected order/line keys (aggregate per
--                      item+location, never per reservation)
--   duplicate_captures surplus capture rows per payment, or over-capture
--   coupon_reuse       a limited promotion redeemed by more orders than its
--                      limit (promotion.used is NOT trusted)
--   deadlocks          cumulative PostgreSQL deadlocks for this database
--
-- Note: deadlocks is cumulative for the instance lifetime. Restoring a snapshot
-- does not reset it; the runner must report a baseline delta or restart the DB.

WITH oversold AS (
  SELECT il.inventory_item_id, il.location_id
  FROM reservation_item r
  JOIN inventory_level il
    ON il.inventory_item_id = r.inventory_item_id
   AND il.location_id = r.location_id
   AND il.deleted_at IS NULL
  WHERE r.deleted_at IS NULL
  GROUP BY il.inventory_item_id, il.location_id, il.stocked_quantity
  HAVING sum(r.quantity) > il.stocked_quantity
),
counters AS (
  SELECT
    'negative_stock'::text AS metric,
    (
      (SELECT count(*) FROM inventory_level
       WHERE (stocked_quantity < 0 OR reserved_quantity < 0)
         AND deleted_at IS NULL)
      + (SELECT count(*) FROM reservation_item
         WHERE quantity < 0 AND deleted_at IS NULL)
    )::bigint AS value

  UNION ALL

  SELECT
    'oversold_orders'::text,
    count(DISTINCT k)::bigint
  FROM (
    SELECT COALESCE('order:' || oi.order_id, 'res:' || r.id) AS k
    FROM reservation_item r
    JOIN oversold os
      ON os.inventory_item_id = r.inventory_item_id
     AND os.location_id = r.location_id
    LEFT JOIN order_item oi
      ON oi.item_id = r.line_item_id
     AND oi.deleted_at IS NULL
    WHERE r.deleted_at IS NULL
  ) oversold_keys

  UNION ALL

  SELECT
    'duplicate_captures'::text,
    (
      COALESCE((
        SELECT sum(GREATEST(n - 1, 0))
        FROM (
          SELECT payment_id, count(*) AS n
          FROM capture
          WHERE deleted_at IS NULL
          GROUP BY payment_id
        ) per_payment
      ), 0)
      +
      COALESCE((
        SELECT count(*)
        FROM (
          SELECT c.payment_id
          FROM capture c
          JOIN payment p ON p.id = c.payment_id AND p.deleted_at IS NULL
          WHERE c.deleted_at IS NULL
          GROUP BY c.payment_id, p.amount
          HAVING sum(c.amount) > p.amount
        ) over_captured
      ), 0)
    )::bigint

  UNION ALL

  SELECT
    'coupon_reuse'::text,
    COALESCE(sum(GREATEST(redemptions - p."limit", 0)), 0)::bigint
  FROM (
    SELECT op.promotion_id, count(DISTINCT op.order_id) AS redemptions
    FROM order_promotion op
    JOIN "order" o
      ON o.id = op.order_id
     AND o.canceled_at IS NULL
     AND o.deleted_at IS NULL
    GROUP BY op.promotion_id
  ) u
  JOIN promotion p ON p.id = u.promotion_id AND p.deleted_at IS NULL
  WHERE p."limit" IS NOT NULL

  UNION ALL

  SELECT
    'deadlocks'::text,
    coalesce(max(deadlocks), 0)::bigint
  FROM pg_stat_database
  WHERE datname = current_database()
)
SELECT metric, value
FROM counters
ORDER BY metric;
