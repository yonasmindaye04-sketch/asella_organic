-- ===================================================================
-- 067_session_epoch.sql
-- Asella Organic — Per-account session epoch (ASE-2026-018)
--
-- Why:
--   A password change was only ever allowed to touch the REFRESH tokens:
--
--       DELETE FROM refresh_tokens WHERE user_id = ?
--
--   The ACCESS tokens were left alone. They are stateless JWTs with a
--   one-hour lifetime, and nothing in them says "this was minted before
--   the password changed". So after a password change - which is the
--   step a person takes precisely because they believe the old
--   credential may be compromised - a stolen access token kept working
--   for up to another hour, on every device, with no way to cut it
--   short. Logging out did not help either: logout blocklists the JTI
--   of the token that was presented, not the other access tokens that
--   were minted for the same account.
--
--   A session epoch is the standard answer. Every account carries a
--   counter, the counter is written into each access token as the
--   "epoch" claim, and any change that must invalidate live sessions
--   increments the counter. A token whose epoch is behind the
--   account's current epoch was minted before the change and is
--   refused from the next request onwards - no token registry, no
--   per-device bookkeeping, and the decision is made against the
--   account row that every session already depends on.
--
--   The counter starts at 0. Tokens minted before this migration
--   carry no epoch claim and are read as epoch 0, so they keep working
--   exactly as they did until the account's password changes for the
--   first time. That is deliberate: a deploy must not sign everybody
--   out, but the first password change must sign everybody out.
--
-- Note for operators:
--   Counter changes are not secret and do not need to be. The value
--   only means something next to the signing key, which is what makes
--   a forged epoch useless.
-- ===================================================================

DROP PROCEDURE IF EXISTS add_session_epoch;
DELIMITER //
CREATE PROCEDURE add_session_epoch()
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'staff_users'
      AND COLUMN_NAME = 'session_epoch'
  ) THEN
    ALTER TABLE staff_users
      ADD COLUMN session_epoch INT UNSIGNED NOT NULL DEFAULT 0;
  END IF;
END//
DELIMITER ;
CALL add_session_epoch();
DROP PROCEDURE IF EXISTS add_session_epoch;

INSERT IGNORE INTO migrations_log (filename) VALUES ('067_session_epoch.sql');
