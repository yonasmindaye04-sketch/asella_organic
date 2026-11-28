-- ===================================================================
-- 065_orders_list_index.sql
-- Asella Organic — Index for the order list query
--
-- Numbering: 064 is taken by 064_idempotency_scope.sql, so this ships
-- as 065.
--
-- Why:
--   GET /api/orders filters on `o.deleted_at IS NULL` and orders by
--   `o.created_at DESC`. Until this index existed MySQL had no index
--   that covers that filter + sort, so every list request ran a full
--   scan of the orders table plus a filesort, and the COUNT(*) that
--   produces `meta.total` full-scanned as well.
--
--   GET /api/orders is the hot read path: the Order Tracking screen
--   loads the whole order book, and the Sidebar / Dashboard / Expenses
--   screens read it too. A single screen load therefore triggered one
--   full table scan per page of results, multiplied by the number of
--   staff using the dashboard at the same time.
--
--   (deleted_at, created_at) lets MySQL satisfy the soft-delete filter
--   and the ORDER BY from the index itself, and makes the COUNT(*)
--   a covering index scan.
--
-- Written with the information_schema guard, the same style as
-- 013_staff_telegram_username.sql, so that it is idempotent and runs
-- on MySQL 8 and MariaDB alike — `CREATE INDEX IF NOT EXISTS` is
-- MariaDB-only syntax, and CI runs against MySQL 8.
-- ===================================================================

DROP PROCEDURE IF EXISTS add_orders_list_index;
DELIMITER //
CREATE PROCEDURE add_orders_list_index()
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders'
      AND INDEX_NAME = 'idx_orders_list'
  ) THEN
    CREATE INDEX idx_orders_list ON orders (deleted_at, created_at);
  END IF;
END//
DELIMITER ;
CALL add_orders_list_index();
DROP PROCEDURE IF EXISTS add_orders_list_index;

INSERT IGNORE INTO migrations_log (filename) VALUES ('065_orders_list_index.sql');
