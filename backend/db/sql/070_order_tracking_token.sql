-- ===================================================================
-- 070_order_tracking_token.sql
-- Asella Organic — A tracking token for the public tracking endpoint
-- (ASE-2026-026)
--
-- Why:
--   The order id was the thing that opened the public tracking
--   endpoint GET /api/orders/track/:id. An order id is a database key:
--   it is printed on a receipt, shown to the staff, written into a
--   Telegram message and typed into a chat. It is not a secret, and it
--   cannot be one.
--
--   Its randomness was 32 bits (four random bytes rendered as eight hex
--   characters), which is the bare minimum for an identifier - and the
--   tracking endpoint answers with the customer's phone, address and
--   notes. A weak capability guarding customer data is a weak
--   capability guarding customer data.
--
--   So the tracking endpoint now needs a TRACKING TOKEN: a UUIDv4
--   (122 bits) that is handed to the customer when the order is placed
--   and is required to track it. The order id is still shown - it is
--   how the order is spoken about - but it no longer opens anything.
--
--   The order id itself gets eight random bytes instead of four. Sixty-
--   four bits does not make it a secret either, but an identifier that
--   is not a capability should not be one bit away from being one.
--
-- Note for operators:
--   The existing orders are given a token as well, so every order has
--   one and the column can be NOT NULL. Those tokens are not known to
--   the customers who placed the orders: a customer who tracked an old
--   order by its id has to ask the shop for the tracking link. That is
--   the point of the change - the id was never meant to be the key to
--   somebody else's address.
--
--   The column carries DEFAULT (UUID()), so a row inserted without a
--   token still gets a unique one. The application always sets the
--   token itself; the default is there so that a row can never end up
--   without one, and so that the unique index cannot be tripped by two
--   rows that share an empty token.
-- ===================================================================

DROP PROCEDURE IF EXISTS add_tracking_token;
DELIMITER //
CREATE PROCEDURE add_tracking_token()
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'orders'
      AND COLUMN_NAME = 'tracking_token'
  ) THEN
    ALTER TABLE orders
      ADD COLUMN tracking_token CHAR(36) NULL;
  END IF;
END//
DELIMITER ;
CALL add_tracking_token();
DROP PROCEDURE IF EXISTS add_tracking_token;

-- Every order gets a token, including the ones that are already there.
UPDATE orders SET tracking_token = UUID() WHERE tracking_token IS NULL;

DROP PROCEDURE IF EXISTS require_tracking_token;
DELIMITER //
CREATE PROCEDURE require_tracking_token()
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'orders'
      AND COLUMN_NAME = 'tracking_token'
      AND IS_NULLABLE = 'YES'
  ) THEN
    ALTER TABLE orders
      MODIFY COLUMN tracking_token CHAR(36) NOT NULL DEFAULT (UUID());
  END IF;
END//
DELIMITER ;
CALL require_tracking_token();
DROP PROCEDURE IF EXISTS require_tracking_token;

DROP PROCEDURE IF EXISTS add_tracking_token_index;
DELIMITER //
CREATE PROCEDURE add_tracking_token_index()
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'orders'
      AND INDEX_NAME = 'idx_orders_tracking_token'
  ) THEN
    ALTER TABLE orders
      ADD UNIQUE INDEX idx_orders_tracking_token (tracking_token);
  END IF;
END//
DELIMITER ;
CALL add_tracking_token_index();
DROP PROCEDURE IF EXISTS add_tracking_token_index;

INSERT IGNORE INTO migrations_log (filename) VALUES ('070_order_tracking_token.sql');
