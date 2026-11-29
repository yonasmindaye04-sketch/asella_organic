-- ===================================================================
-- 069_reserved_quantity.sql
-- Asella Organic — Hold stock for accepted orders (ASE-2026-017)
--
-- Why:
--   An order was checked against the stock only when it was marked
--   "Delivered". Until then the stock on hand was free for everybody:
--   two orders for the same five jars of honey were both accepted, and
--   the second one failed at fulfilment, long after the customer had
--   paid for it.
--
--   The ordering itself decides whether the stock exists. A product
--   with inventory_quantity = 0 was "in stock" for the ordering
--   endpoint and out of stock for the shop window at the same time.
--
--   So the stock is now HELD when the order is accepted and taken when
--   it is fulfilled. products.reserved_quantity is the total of those
--   holds, and the stock that is actually available to a new order is:
--
--       inventory_quantity - reserved_quantity
--
--   The hold is taken with a single conditional UPDATE:
--
--       UPDATE products
--          SET reserved_quantity = reserved_quantity + ?
--        WHERE id = ?
--          AND (inventory_quantity - reserved_quantity) >= ?
--
--   The condition and the increment are one statement, so two orders
--   that race for the same last units cannot both win: the second one
--   waits for the row lock, reads the reserved quantity the first one
--   wrote, and fails the condition.
--
--   reserved_quantity is deliberately NOT touched by the inventory
--   guard trigger (trg_prevent_direct_stock_update), which only
--   watches inventory_quantity. A hold is not a movement of stock:
--   nothing leaves the warehouse when an order is placed, and the
--   ledger in inventory_movements stays the record of what really
--   moved.
--
-- Note for operators:
--   A hold is released when the order is delivered (the stock leaves
--   then, and the hold is consumed with it) or when the order is
--   cancelled before it is fulfilled. An order whose items are edited
--   while it is still waiting has its hold adjusted to match.
--
--   The existing orders keep no hold: they were accepted before this
--   migration and they are fulfilled the way they always were. Their
--   holds are simply zero, so an order that is cancelled returns
--   nothing to the pool - nothing was taken out of it.
-- ===================================================================

DROP PROCEDURE IF EXISTS add_reserved_quantity;
DELIMITER //
CREATE PROCEDURE add_reserved_quantity()
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'products'
      AND COLUMN_NAME = 'reserved_quantity'
  ) THEN
    ALTER TABLE products
      ADD COLUMN reserved_quantity INT NOT NULL DEFAULT 0 CHECK (reserved_quantity >= 0);
  END IF;
END//
DELIMITER ;
CALL add_reserved_quantity();
DROP PROCEDURE IF EXISTS add_reserved_quantity;

INSERT IGNORE INTO migrations_log (filename) VALUES ('069_reserved_quantity.sql');
