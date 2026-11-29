-- ===================================================================
-- 068_refresh_token_rotation.sql
-- Asella Organic — Single-use refresh tokens with reuse detection
--              (ASE-2026-023)
--
-- Why:
--   The refresh token used to be a single row that was MUTATED in place
--   on every exchange:
--
--       UPDATE refresh_tokens SET token_hash = ?, expires_at = ? WHERE id = ?
--
--   The old hash was overwritten, so the token that was just spent
--   could not be found again - which sounds like single use, but only
--   by accident, and only because the row was reused rather than
--   replaced. Three things were wrong with it:
--
--     1. It was not single use in any enforceable sense. The exchange
--        was a SELECT followed by an UPDATE with no lock between them.
--        Two requests that presented the same token at the same time
--        both read the row and both wrote to it, so one refresh token
--        could be turned into two sessions.
--
--     2. Nothing recorded that a token had been spent. A replay was
--        therefore indistinguishable from a first use: the server
--        simply did not find the token any more. A stolen token that
--        was replayed could not be recognised as a stolen token, so
--        the legitimate session it was cloned from could not be cut
--        off.
--
--     3. The token was not tied to the session it belonged to. Every
--        token of an account was an independent row, so "log this
--        device out" was impossible - the best the server could do was
--        delete the row that happened to be presented, which killed
--        exactly one device and left the rest of the account signed
--        in.
--
--   This migration adds what rotation with reuse detection needs:
--
--     family_id   the session the token belongs to. Every rotation of
--                that session keeps the same family, so the whole
--                chain can be revoked in one statement.
--     parent_id   the row this token replaced.
--     used_at     when the token was spent. A token with a used_at is
--                a replay, and the server can now say so.
--     revoked_at  when the family was cut off.
--
--   Rows that were already in the table become the root of their own
--   family (family_id = id), so a database that is upgraded in place
--   keeps working and each existing token can still be revoked on its
--   own.
--
-- Note for operators:
--   Spent tokens are kept, not deleted, so that a replay can be told
--   apart from a forgery. They are removed by the application's
--   housekeeping once they are long past their expiry.
-- ===================================================================

DROP PROCEDURE IF EXISTS add_refresh_token_rotation_columns;
DELIMITER //
CREATE PROCEDURE add_refresh_token_rotation_columns()
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'refresh_tokens'
      AND COLUMN_NAME = 'family_id'
  ) THEN
    ALTER TABLE refresh_tokens ADD COLUMN family_id CHAR(36) NOT NULL DEFAULT '';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'refresh_tokens'
      AND COLUMN_NAME = 'parent_id'
  ) THEN
    ALTER TABLE refresh_tokens ADD COLUMN parent_id CHAR(36) NULL;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'refresh_tokens'
      AND COLUMN_NAME = 'used_at'
  ) THEN
    ALTER TABLE refresh_tokens ADD COLUMN used_at DATETIME NULL;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'refresh_tokens'
      AND COLUMN_NAME = 'revoked_at'
  ) THEN
    ALTER TABLE refresh_tokens ADD COLUMN revoked_at DATETIME NULL;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'refresh_tokens'
      AND INDEX_NAME = 'idx_refresh_tokens_family'
  ) THEN
    CREATE INDEX idx_refresh_tokens_family ON refresh_tokens (family_id);
  END IF;
END//
DELIMITER ;
CALL add_refresh_token_rotation_columns();
DROP PROCEDURE IF EXISTS add_refresh_token_rotation_columns;

-- Every token that was already issued becomes the root of its own
-- family, so it can still be revoked individually.
UPDATE refresh_tokens SET family_id = id WHERE family_id IS NULL OR family_id = '';

INSERT IGNORE INTO migrations_log (filename) VALUES ('068_refresh_token_rotation.sql');
