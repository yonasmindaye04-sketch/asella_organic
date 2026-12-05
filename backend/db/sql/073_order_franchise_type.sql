-- ===================================================================
-- 073_order_franchise_type.sql
-- Asella Organic - make bulk/franchise identity durable
--
-- Why:
--   A bulk order was identified by the line "Franchise Type: X" inside
--   orders.notes. Every status update replaced the whole notes column
--   with the new status note, so the first time a bulk order was
--   advanced it became indistinguishable from a retail order. The admin
--   price panel then disappeared (its gate reads this marker) and
--   PATCH /api/orders/:id/items/prices answered 403. The order could
--   never be repriced again.
--
-- What:
--   1. Ensure orders.franchise_type exists (the base schema has it; this
--      keeps the migration safe on older installs).
--   2. Copy the marker out of notes for every order that still has it.
--   3. Orders whose notes were already overwritten cannot be recovered
--      from data. An administrator can classify those from the order
--      drawer (PATCH /api/orders/:id/franchise-type), which is audited.
--
--   The application also writes franchise_type at creation from now on;
--   this backfill is for the rows that predate it.
-- ===================================================================

DROP PROCEDURE IF EXISTS add_order_franchise_type;
DELIMITER //
CREATE PROCEDURE add_order_franchise_type()
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'orders'
      AND COLUMN_NAME = 'franchise_type'
  ) THEN
    ALTER TABLE orders
      ADD COLUMN franchise_type VARCHAR(100) NULL AFTER order_type;
  END IF;
END//
DELIMITER ;
CALL add_order_franchise_type();
DROP PROCEDURE IF EXISTS add_order_franchise_type;

-- "Franchise Type: Distributor\nCall after 5pm" -> "Distributor".
-- LOCATE on LOWER(notes) keeps this case-insensitive like the application
-- parser; SUBSTRING_INDEX is case-sensitive and would otherwise leave the
-- whole note in the column. The first line is split off and any CR from a
-- Windows line ending is removed.
UPDATE orders
   SET franchise_type = NULLIF(
         TRIM(REPLACE(
           SUBSTRING_INDEX(
             SUBSTRING(
               notes,
               LOCATE('franchise type:', LOWER(notes)) + CHAR_LENGTH('franchise type:')
             ),
             CHAR(10),
             1
           ),
           CHAR(13),
           ''
         )),
         ''
       )
 WHERE (franchise_type IS NULL OR franchise_type = '')
   AND LOWER(notes) LIKE '%franchise type:%';

-- A marker with nothing after it is not a classification.
UPDATE orders
   SET franchise_type = NULL
 WHERE franchise_type IS NOT NULL
   AND TRIM(franchise_type) = '';

INSERT IGNORE INTO migrations_log (filename) VALUES ('073_order_franchise_type.sql');
