-- ===================================================================
-- 074_fixed_discount_promotions.sql
-- Asella Organic — Admin-managed Fixed Discount, Banner & Notifier System
--
-- Creates:
--   1. promotions            — Campaign rules, fixed ETB discount, banners, schedule
--   2. promotion_targets     — Optional scoping to product_groups or products
--   3. promotion_redemptions — Per-order redemption audit ledger
--   4. promotion_broadcasts  — Multi-channel posting / notification log
--
-- Alters (idempotently):
--   • orders: adds subtotal, discount_total, promotion_id, promotion_title
--   • customer_notifications: ensures order_id allows NULL for promo bell pushes
-- ===================================================================

-- ── 1. promotions ───────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS promotions (
  id                    CHAR(36)      PRIMARY KEY,
  title_en              VARCHAR(120)  NOT NULL,
  title_am              VARCHAR(120)  NULL,
  title_or              VARCHAR(120)  NULL,
  subtitle_en           VARCHAR(255)  NULL,
  subtitle_am           VARCHAR(255)  NULL,
  subtitle_or           VARCHAR(255)  NULL,
  cta_label_en          VARCHAR(60)   NULL,
  cta_label_am          VARCHAR(60)   NULL,
  cta_label_or          VARCHAR(60)   NULL,
  cta_url               VARCHAR(255)  NULL,
  fixed_discount_amount DECIMAL(12,2) NOT NULL,
  min_order_amount      DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  applies_to_website    TINYINT(1)    NOT NULL DEFAULT 1,
  applies_to_tma        TINYINT(1)    NOT NULL DEFAULT 1,
  placement             ENUM('top_bar','hero_banner','both') NOT NULL DEFAULT 'both',
  banner_image_url      TEXT          NULL,
  banner_theme          VARCHAR(32)   NOT NULL DEFAULT 'forest',
  dismissible           TINYINT(1)    NOT NULL DEFAULT 1,
  priority              INT           NOT NULL DEFAULT 0,
  usage_limit           INT           NULL,
  used_count            INT           NOT NULL DEFAULT 0,
  status                ENUM('draft','scheduled','active','paused','ended') NOT NULL DEFAULT 'draft',
  start_at              DATETIME      NULL,
  end_at                DATETIME      NULL,
  created_by            CHAR(36)      NULL,
  created_at            DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at            DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  deleted_at            DATETIME      NULL,
  INDEX idx_promotions_active_lookup (status, deleted_at, start_at, end_at, priority)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ── 2. promotion_targets ────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS promotion_targets (
  id           INT AUTO_INCREMENT PRIMARY KEY,
  promotion_id CHAR(36) NOT NULL,
  target_type  ENUM('product_group','product') NOT NULL,
  target_id    CHAR(36) NOT NULL,
  UNIQUE KEY uq_promo_target (promotion_id, target_type, target_id),
  CONSTRAINT fk_promo_targets_promo
    FOREIGN KEY (promotion_id) REFERENCES promotions(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ── 3. promotion_redemptions ────────────────────────────────────────
CREATE TABLE IF NOT EXISTS promotion_redemptions (
  id              CHAR(36)      PRIMARY KEY,
  promotion_id    CHAR(36)      NOT NULL,
  order_id        VARCHAR(50)   NOT NULL,
  customer_id     CHAR(36)      NULL,
  chat_id         BIGINT        NULL,
  channel         ENUM('website','tma') NOT NULL,
  subtotal_amount DECIMAL(12,2) NOT NULL,
  discount_amount DECIMAL(12,2) NOT NULL,
  created_at      DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_promo_redemption_order (order_id),
  INDEX idx_promo_redemptions_promo (promotion_id, created_at),
  CONSTRAINT fk_promo_redemptions_promo
    FOREIGN KEY (promotion_id) REFERENCES promotions(id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ── 4. promotion_broadcasts ─────────────────────────────────────────
CREATE TABLE IF NOT EXISTS promotion_broadcasts (
  id              CHAR(36)     PRIMARY KEY,
  promotion_id    CHAR(36)     NOT NULL,
  channel         ENUM('tma_bell','telegram_channel','telegram_dm','sms') NOT NULL,
  status          ENUM('queued','sending','sent','failed') NOT NULL DEFAULT 'queued',
  recipient_count INT          NOT NULL DEFAULT 0,
  error_message   VARCHAR(500) NULL,
  sent_by         CHAR(36)     NULL,
  sent_at         DATETIME     NULL,
  created_at      DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_promo_broadcasts_promo (promotion_id, channel, status),
  CONSTRAINT fk_promo_broadcasts_promo
    FOREIGN KEY (promotion_id) REFERENCES promotions(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ── 5. Alter orders (idempotent) ────────────────────────────────────
DROP PROCEDURE IF EXISTS add_order_promotion_columns;
DELIMITER //
CREATE PROCEDURE add_order_promotion_columns()
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'orders'
      AND COLUMN_NAME = 'subtotal'
  ) THEN
    ALTER TABLE orders
      ADD COLUMN subtotal DECIMAL(12,2) NULL AFTER total;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'orders'
      AND COLUMN_NAME = 'discount_total'
  ) THEN
    ALTER TABLE orders
      ADD COLUMN discount_total DECIMAL(12,2) NOT NULL DEFAULT 0.00 AFTER subtotal;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'orders'
      AND COLUMN_NAME = 'promotion_id'
  ) THEN
    ALTER TABLE orders
      ADD COLUMN promotion_id CHAR(36) NULL AFTER discount_total;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'orders'
      AND COLUMN_NAME = 'promotion_title'
  ) THEN
    ALTER TABLE orders
      ADD COLUMN promotion_title VARCHAR(255) NULL AFTER promotion_id;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'orders'
      AND INDEX_NAME = 'idx_orders_promotion_id'
  ) THEN
    CREATE INDEX idx_orders_promotion_id ON orders (promotion_id);
  END IF;

  -- Backfill historical orders where subtotal has not yet been recorded.
  UPDATE orders
     SET subtotal = total
   WHERE subtotal IS NULL;

  -- Ensure customer_notifications.order_id permits NULL for promo bell pushes.
  IF EXISTS (
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'customer_notifications'
      AND COLUMN_NAME = 'order_id'
      AND IS_NULLABLE = 'NO'
  ) THEN
    ALTER TABLE customer_notifications
      MODIFY COLUMN order_id VARCHAR(50) NULL;
  END IF;
END//
DELIMITER ;
CALL add_order_promotion_columns();
DROP PROCEDURE IF EXISTS add_order_promotion_columns;

INSERT IGNORE INTO migrations_log (filename) VALUES ('074_fixed_discount_promotions.sql');
