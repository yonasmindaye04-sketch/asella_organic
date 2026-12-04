-- ===================================================================
-- 072_order_line_price_override.sql
-- Asella Organic - per-line admin price overrides (ASE-2026-029)
--
-- Why:
--   ASE-2026-001 closed the "client controls the selling price" loophole,
--   so every public order line is priced from products.price and any
--   unit_price sent by a customer is ignored. That closed the security
--   hole, but it also removed the administrator's ability to record a
--   negotiated bulk/franchise price.
--
-- What:
--   Add audit columns to order_items:
--
--     original_price  - catalogue price captured when the line was placed.
--     override_reason - why an administrator changed the charged price.
--     override_by     - administrator who applied the change.
--     override_at     - when the change was applied.
--
--   unit_price remains the price actually charged for the line. That is
--   important: existing revenue, customer-spend and product-performance
--   reports already sum order_items.unit_price. Keeping the effective
--   charge there means those reports remain correct without rewriting
--   every query. original_price preserves the catalogue value for the
--   receipt and the audit trail.
--
--   unit_cost is not touched. COGS keeps the historical cost snapshot,
--   so gross margin still reflects the real cost of goods sold.
--
--   Existing rows are backfilled: original_price = unit_price, with no
--   override metadata.
-- ===================================================================

DROP PROCEDURE IF EXISTS add_order_line_price_override;
DELIMITER //
CREATE PROCEDURE add_order_line_price_override()
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'order_items'
      AND COLUMN_NAME = 'original_price'
  ) THEN
    ALTER TABLE order_items
      ADD COLUMN original_price DECIMAL(12,2) NOT NULL DEFAULT 0 AFTER unit_price;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'order_items'
      AND COLUMN_NAME = 'override_reason'
  ) THEN
    ALTER TABLE order_items
      ADD COLUMN override_reason VARCHAR(255) NULL AFTER original_price;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'order_items'
      AND COLUMN_NAME = 'override_by'
  ) THEN
    ALTER TABLE order_items
      ADD COLUMN override_by VARCHAR(100) NULL AFTER override_reason;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'order_items'
      AND COLUMN_NAME = 'override_at'
  ) THEN
    ALTER TABLE order_items
      ADD COLUMN override_at DATETIME NULL AFTER override_by;
  END IF;

  -- Existing lines had no administrator override. Their charged price was
  -- their catalogue price, so that is the correct historical original.
  UPDATE order_items
     SET original_price = unit_price
   WHERE original_price = 0 AND unit_price <> 0;
END//
DELIMITER ;
CALL add_order_line_price_override();
DROP PROCEDURE IF EXISTS add_order_line_price_override;

INSERT IGNORE INTO migrations_log (filename) VALUES ('072_order_line_price_override.sql');
