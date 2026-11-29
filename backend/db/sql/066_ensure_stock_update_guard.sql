-- ===================================================================
-- 066_ensure_stock_update_guard.sql
-- Asella Organic — Make sure the stock-write guard trigger is present
--
-- Why:
--   Migration 046 creates trg_prevent_direct_stock_update, which
--   refuses any UPDATE of products.inventory_quantity that did not come
--   through recordMovement(). The blessed writer opts in through the
--   connection-scoped session variable @asella_stock_movement, which it
--   sets immediately around its own UPDATE and revokes straight after.
--
--   migrations_log records the FILENAME of a migration, not the
--   contents of the file at the time. A database that applied 046 while
--   the file had a different body keeps the OLD effect, and a later
--   edit to that file is invisible to the runner because the name is
--   already in the log. On the copy of the production data the trigger
--   was absent even though 046 was recorded as applied, so
--   products.inventory_quantity could be edited directly, bypassing
--   inventory_movements and letting the ledger and the stock on hand
--   drift apart.
--
--   This migration puts the guard back where it is missing and does
--   nothing where it is already there, so it is safe on any database:
--   a fresh install, a production server, or a local copy.
--
-- Portability:
--   CREATE TRIGGER IF NOT EXISTS is MariaDB-only syntax and CI runs
--   MySQL 8, so the trigger is created through PREPARE/EXECUTE behind
--   an information_schema guard - the same pattern 049 and 065 use. A
--   trigger cannot be created directly inside a stored procedure, which
--   is why the DDL is prepared as text and executed.
--
-- Note for operators:
--   Once this guard is in place, editing stock with raw SQL is refused.
--   The supported way to change stock is the application (the stock
--   adjustment endpoint), which writes both the product row and the
--   inventory_movements row in one transaction. For a deliberate one-off
--   correction, set the session variable on that connection:
--       SET @asella_stock_movement = 1;
--       UPDATE products SET inventory_quantity = 0 WHERE id = '...';
-- ===================================================================

DROP PROCEDURE IF EXISTS ensure_stock_update_guard;
DELIMITER //
CREATE PROCEDURE ensure_stock_update_guard()
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.TRIGGERS
    WHERE TRIGGER_SCHEMA = DATABASE()
      AND TRIGGER_NAME = 'trg_prevent_direct_stock_update'
  ) THEN
    -- The trigger text is kept on ONE line on purpose. migrate.cjs splits a
    -- file into statements on lines that end with a semicolon, and it tracks
    -- BEGIN/END depth from the start of each line. A multi-line trigger body
    -- would put a stray BEGIN and END into that depth count and make the
    -- runner swallow the CALL below.
    SET @create_guard = 'CREATE TRIGGER trg_prevent_direct_stock_update BEFORE UPDATE ON products FOR EACH ROW BEGIN IF COALESCE(@asella_stock_movement, 0) = 0 AND NEW.inventory_quantity <> OLD.inventory_quantity THEN SIGNAL SQLSTATE ''45000'' SET MESSAGE_TEXT = ''Direct inventory_quantity update forbidden. Use recordMovement() instead.''; END IF; END';
    PREPARE guard_stmt FROM @create_guard;
    EXECUTE guard_stmt;
    DEALLOCATE PREPARE guard_stmt;
  END IF;
END//
DELIMITER ;
CALL ensure_stock_update_guard();
DROP PROCEDURE IF EXISTS ensure_stock_update_guard;

INSERT IGNORE INTO migrations_log (filename) VALUES ('066_ensure_stock_update_guard.sql');
