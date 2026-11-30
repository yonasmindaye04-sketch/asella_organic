-- ===================================================================
-- 071_order_stock_status.sql
-- Asella Organic - orders accepted while an item is out of stock
--
-- Why:
--   The order endpoint refused an order when the stock was short
--   ("Insufficient stock for Coffee (500g). Available: 0") and the
--   customer walked away. For a shop that sells a harvest, "out of
--   stock today" often means "back in a few days", and refusing the
--   sale loses the customer as well as the order.
--
--   The order is now accepted either way:
--
--     stock_status = 'reserved'    the stock was held for it;
--     stock_status = 'backordered' one or more lines could not be
--                                  held, and the order waits for the
--                                  stock to arrive.
--
--   backorder_items keeps what was missing, so the admin can see what
--   to restock and the customer can be told which item is delayed.
--   The hold is still taken for every line that IS available, so an
--   order that is partly available holds its part.
--
--   A backordered order holds nothing for the missing lines. When the
--   stock arrives the order can be moved forward and delivered like
--   any other; until then the delivery guard still refuses to
--   deliver stock that is not there.
-- ===================================================================

DROP PROCEDURE IF EXISTS add_order_stock_status;
DELIMITER //
CREATE PROCEDURE add_order_stock_status()
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'orders'
      AND COLUMN_NAME = 'stock_status'
  ) THEN
    ALTER TABLE orders
      ADD COLUMN stock_status VARCHAR(16) NOT NULL DEFAULT 'reserved';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'orders'
      AND COLUMN_NAME = 'backorder_items'
  ) THEN
    ALTER TABLE orders
      ADD COLUMN backorder_items JSON NULL;
  END IF;
END//
DELIMITER ;
CALL add_order_stock_status();
DROP PROCEDURE IF EXISTS add_order_stock_status;

INSERT IGNORE INTO migrations_log (filename) VALUES ('071_order_stock_status.sql');
