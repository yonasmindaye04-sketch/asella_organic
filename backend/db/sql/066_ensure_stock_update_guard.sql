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
--   This migration re-creates the guard from its single source of
--   truth, so the trigger is present with its current definition on
--   every database - a fresh install, a production server, or a local
--   copy. It is applied once per database and recorded in
--   migrations_log like any other migration.
--
-- Writing the DDL directly, rather than through PREPARE/EXECUTE behind
-- an information_schema guard, is deliberate: CREATE TRIGGER is not on
-- the list of statements MySQL 8 permits in a prepared statement, so a
-- prepared CREATE TRIGGER fails on MySQL 8 (which CI and production
-- run) while working on MariaDB. The plain DROP/CREATE below is the
-- same pattern migration 046 uses and behaves identically on both.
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

DROP TRIGGER IF EXISTS trg_prevent_direct_stock_update;

DELIMITER $$
CREATE TRIGGER trg_prevent_direct_stock_update
BEFORE UPDATE ON products
FOR EACH ROW
BEGIN
  IF COALESCE(@asella_stock_movement, 0) = 0
     AND NEW.inventory_quantity <> OLD.inventory_quantity THEN
    SIGNAL SQLSTATE '45000'
    SET MESSAGE_TEXT = 'Direct inventory_quantity update forbidden. Use recordMovement() instead.';
  END IF;
END$$
DELIMITER ;

INSERT IGNORE INTO migrations_log (filename) VALUES ('066_ensure_stock_update_guard.sql');
