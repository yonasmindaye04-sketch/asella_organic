/**
 * src/routes/promotions.ts
 * Asella Organic — Admin-managed Fixed Discount, Banner & Notifier API
 *
 * Public:
 *   GET  /active?channel=website|tma   — Active banner + discount rule
 *   POST /preview                      — Server-side cart discount preview
 *
 * Admin only:
 *   GET    /                           — List all promotions + metrics
 *   GET    /:id                        — Single promotion detail + broadcasts
 *   POST   /                           — Create promotion
 *   PATCH  /:id                        — Update promotion
 *   PATCH  /:id/status                 — Quick status toggle
 *   DELETE /:id                        — Soft delete
 *   POST   /:id/broadcast              — Dispatch notifier / posting channels
 */

import { Router, Request, Response } from "express";
import crypto from "crypto";
import pool from "../config/db.js";
import { authenticate, authorise } from "../middleware/auth.js";
import { validate } from "../middleware/validate.js";
import { apiCache, clearApiCache } from "../middleware/apiCache.js";
import { logAndSafeMessage } from "../lib/safeError.js";
import {
  CreatePromotionSchema,
  UpdatePromotionSchema,
  UpdatePromotionStatusSchema,
  PromotionPreviewSchema,
  PromotionBroadcastSchema,
} from "../schemas/promotions.js";
import {
  getActivePromotion,
  loadPromotionTargets,
  normalizePromotionRow,
  toPublicPromotion,
  evaluatePromotionDiscount,
  type PromotionChannel,
  type DiscountLineItem,
} from "../lib/promotions.js";
import { dispatchPromotionBroadcast } from "../lib/promotionNotifier.js";

const router = Router();
const adminOnly = [authenticate, authorise("admin")];

function toSqlDateTime(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 19).replace("T", " ");
}

async function fetchPromotionById(id: string) {
  const [rows] = (await pool.query(
    `SELECT * FROM promotions WHERE id = ? AND deleted_at IS NULL LIMIT 1`,
    [id]
  )) as [any[], any];
  if (!rows || rows.length === 0) return null;
  const targets = await loadPromotionTargets(pool, id);
  return normalizePromotionRow(rows[0], targets);
}

// ── Public: Active promotion for storefront or Mini App ──────────────────────
router.get("/active", apiCache, async (req: Request, res: Response): Promise<void> => {
  try {
    const rawChannel = String(req.query.channel ?? "website").toLowerCase();
    const channel: PromotionChannel = rawChannel === "tma" ? "tma" : "website";
    const promotion = await getActivePromotion(pool, channel);

    res.json({
      success: true,
      data: promotion ? toPublicPromotion(promotion) : null,
    });
  } catch (err: any) {
    res.status(500).json({
      success: false,
      error: logAndSafeMessage(req, err, "Failed to load active promotion"),
    });
  }
});

// ── Public: Server-side cart discount preview ────────────────────────────────
router.post(
  "/preview",
  validate(PromotionPreviewSchema),
  async (req: Request, res: Response): Promise<void> => {
    try {
      const { channel, items } = req.body as {
        channel: PromotionChannel;
        items: Array<{ product_id?: string; name?: string; package_size?: string; quantity: number }>;
      };

      const resolvedItems: DiscountLineItem[] = [];
      for (const input of items) {
        let productRow: any = null;
        if (input.product_id) {
          const [rows] = (await pool.query(
            `SELECT id, product_group_id, price FROM products WHERE id = ? AND active = 1 LIMIT 1`,
            [input.product_id]
          )) as [any[], any];
          productRow = rows[0] ?? null;
        } else if (input.name) {
          const [rows] = (await pool.query(
            `SELECT id, product_group_id, price FROM products
             WHERE name = ? AND (? = '' OR package_size = ?) AND active = 1 LIMIT 1`,
            [input.name, input.package_size ?? "", input.package_size ?? ""]
          )) as [any[], any];
          productRow = rows[0] ?? null;
        }

        if (productRow) {
          resolvedItems.push({
            product_id: String(productRow.id),
            product_group_id: productRow.product_group_id ? String(productRow.product_group_id) : null,
            quantity: input.quantity,
            unit_price: Number(productRow.price),
          });
        }
      }

      const evalResult = await evaluatePromotionDiscount(pool, resolvedItems, channel);
      res.json({
        success: true,
        data: {
          subtotal: evalResult.subtotal,
          eligible_subtotal: evalResult.eligibleSubtotal,
          discount_total: evalResult.discountAmount,
          total: evalResult.netTotal,
          min_order_shortfall: evalResult.minOrderShortfall,
          promotion: evalResult.promotion ? toPublicPromotion(evalResult.promotion) : null,
        },
      });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: logAndSafeMessage(req, err, "Failed to preview discount"),
      });
    }
  }
);

// ── Admin: List all promotions with redemption & broadcast metrics ───────────
router.get("/", ...adminOnly, async (req: Request, res: Response): Promise<void> => {
  try {
    const [rows] = (await pool.query(
      `SELECT p.*,
              COALESCE(r.redemption_count, 0) AS redemption_count,
              COALESCE(r.total_discounted, 0) AS total_discounted,
              COALESCE(b.broadcast_count, 0)  AS broadcast_count
       FROM promotions p
       LEFT JOIN (
         SELECT promotion_id,
                COUNT(*) AS redemption_count,
                SUM(discount_amount) AS total_discounted
         FROM promotion_redemptions
         GROUP BY promotion_id
       ) r ON r.promotion_id = p.id
       LEFT JOIN (
         SELECT promotion_id, COUNT(*) AS broadcast_count
         FROM promotion_broadcasts
         WHERE status = 'sent'
         GROUP BY promotion_id
       ) b ON b.promotion_id = p.id
       WHERE p.deleted_at IS NULL
       ORDER BY p.priority DESC, p.created_at DESC`
    )) as [any[], any];

    const data = await Promise.all(
      rows.map(async (row) => {
        const targets = await loadPromotionTargets(pool, String(row.id));
        return {
          ...normalizePromotionRow(row, targets),
          metrics: {
            redemption_count: Number(row.redemption_count ?? 0),
            total_discounted: Number(row.total_discounted ?? 0),
            broadcast_count: Number(row.broadcast_count ?? 0),
          },
        };
      })
    );

    const [channelConfiguredRows] = (await pool.query(
      `SELECT COUNT(DISTINCT telegram_chat_id) AS telegram_customers
       FROM customers
       WHERE telegram_chat_id IS NOT NULL`
    )) as [any[], any];

    res.json({
      success: true,
      data,
      meta: {
        telegram_channel_configured: Boolean(process.env.TELEGRAM_PROMO_CHANNEL_ID?.trim()),
        telegram_customers: Number(channelConfiguredRows?.[0]?.telegram_customers ?? 0),
      },
    });
  } catch (err: any) {
    res.status(500).json({
      success: false,
      error: logAndSafeMessage(req, err, "Failed to list promotions"),
    });
  }
});

// ── Admin: Get single promotion + broadcast history ──────────────────────────
router.get("/:id", ...adminOnly, async (req: Request, res: Response): Promise<void> => {
  try {
    const id = String(req.params.id);
    const promotion = await fetchPromotionById(id);
    if (!promotion) {
      res.status(404).json({ success: false, error: "Promotion not found" });
      return;
    }

    const [broadcasts] = (await pool.query(
      `SELECT id, channel, status, recipient_count, error_message, sent_by, sent_at, created_at
       FROM promotion_broadcasts
       WHERE promotion_id = ?
       ORDER BY created_at DESC
       LIMIT 30`,
      [id]
    )) as [any[], any];

    const [redemptionStats] = (await pool.query(
      `SELECT COUNT(*) AS redemption_count,
              COALESCE(SUM(discount_amount), 0) AS total_discounted,
              COALESCE(SUM(subtotal_amount), 0) AS gross_subtotal
       FROM promotion_redemptions
       WHERE promotion_id = ?`,
      [id]
    )) as [any[], any];

    res.json({
      success: true,
      data: {
        ...promotion,
        broadcasts,
        metrics: {
          redemption_count: Number(redemptionStats?.[0]?.redemption_count ?? 0),
          total_discounted: Number(redemptionStats?.[0]?.total_discounted ?? 0),
          gross_subtotal: Number(redemptionStats?.[0]?.gross_subtotal ?? 0),
        },
      },
    });
  } catch (err: any) {
    res.status(500).json({
      success: false,
      error: logAndSafeMessage(req, err, "Failed to load promotion"),
    });
  }
});

// ── Admin: Create promotion ──────────────────────────────────────────────────
router.post(
  "/",
  ...adminOnly,
  validate(CreatePromotionSchema),
  async (req: Request, res: Response): Promise<void> => {
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const id = crypto.randomUUID();
      const actorId = (req as any).user?.id ?? null;
      const body = req.body;

      await conn.query(
        `INSERT INTO promotions (
           id, title_en, title_am, title_or,
           subtitle_en, subtitle_am, subtitle_or,
           cta_label_en, cta_label_am, cta_label_or, cta_url,
           fixed_discount_amount, min_order_amount,
           applies_to_website, applies_to_tma,
           placement, banner_image_url, banner_theme, dismissible,
           priority, usage_limit, status, start_at, end_at, created_by
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          body.title_en,
          body.title_am,
          body.title_or,
          body.subtitle_en,
          body.subtitle_am,
          body.subtitle_or,
          body.cta_label_en,
          body.cta_label_am,
          body.cta_label_or,
          body.cta_url,
          body.fixed_discount_amount,
          body.min_order_amount ?? 0,
          body.applies_to_website ? 1 : 0,
          body.applies_to_tma ? 1 : 0,
          body.placement,
          body.banner_image_url,
          body.banner_theme,
          body.dismissible ? 1 : 0,
          body.priority ?? 0,
          body.usage_limit ?? null,
          body.status,
          toSqlDateTime(body.start_at),
          toSqlDateTime(body.end_at),
          actorId,
        ]
      );

      if (Array.isArray(body.targets) && body.targets.length > 0) {
        for (const target of body.targets) {
          await conn.query(
            `INSERT IGNORE INTO promotion_targets (promotion_id, target_type, target_id)
             VALUES (?, ?, ?)`,
            [id, target.target_type, target.target_id]
          );
        }
      }

      await conn.query(
        `INSERT INTO audit_log (table_name, record_id, actor, action, new_values)
         VALUES ('promotions', ?, ?, 'PROMOTION_CREATED', ?)`,
        [id, actorId ?? "admin", JSON.stringify({ title_en: body.title_en, fixed_discount_amount: body.fixed_discount_amount, status: body.status })]
      );

      await conn.commit();
      clearApiCache();

      const created = await fetchPromotionById(id);
      res.status(201).json({ success: true, data: created });
    } catch (err: any) {
      await conn.rollback();
      res.status(500).json({
        success: false,
        error: logAndSafeMessage(req, err, "Failed to create promotion"),
      });
    } finally {
      conn.release();
    }
  }
);

// ── Admin: Update promotion ──────────────────────────────────────────────────
router.patch(
  "/:id",
  ...adminOnly,
  validate(UpdatePromotionSchema),
  async (req: Request, res: Response): Promise<void> => {
    const id = String(req.params.id);
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [existingRows] = (await conn.query(
        `SELECT * FROM promotions WHERE id = ? AND deleted_at IS NULL LIMIT 1`,
        [id]
      )) as [any[], any];
      if (!existingRows || existingRows.length === 0) {
        await conn.rollback();
        res.status(404).json({ success: false, error: "Promotion not found" });
        return;
      }

      const body = req.body;
      const fields: string[] = [];
      const values: any[] = [];

      const scalarMap: Record<string, (v: any) => any> = {
        title_en: (v) => v,
        title_am: (v) => v,
        title_or: (v) => v,
        subtitle_en: (v) => v,
        subtitle_am: (v) => v,
        subtitle_or: (v) => v,
        cta_label_en: (v) => v,
        cta_label_am: (v) => v,
        cta_label_or: (v) => v,
        cta_url: (v) => v,
        fixed_discount_amount: (v) => v,
        min_order_amount: (v) => v,
        applies_to_website: (v) => (v ? 1 : 0),
        applies_to_tma: (v) => (v ? 1 : 0),
        placement: (v) => v,
        banner_image_url: (v) => v,
        banner_theme: (v) => v,
        dismissible: (v) => (v ? 1 : 0),
        priority: (v) => v,
        usage_limit: (v) => v,
        status: (v) => v,
        start_at: (v) => toSqlDateTime(v),
        end_at: (v) => toSqlDateTime(v),
      };

      for (const [key, transform] of Object.entries(scalarMap)) {
        if (Object.prototype.hasOwnProperty.call(body, key)) {
          fields.push(`${key} = ?`);
          values.push(transform(body[key]));
        }
      }

      if (fields.length > 0) {
        values.push(id);
        await conn.query(
          `UPDATE promotions SET ${fields.join(", ")} WHERE id = ?`,
          values
        );
      }

      if (Object.prototype.hasOwnProperty.call(body, "targets") && Array.isArray(body.targets)) {
        await conn.query(`DELETE FROM promotion_targets WHERE promotion_id = ?`, [id]);
        for (const target of body.targets) {
          await conn.query(
            `INSERT IGNORE INTO promotion_targets (promotion_id, target_type, target_id)
             VALUES (?, ?, ?)`,
            [id, target.target_type, target.target_id]
          );
        }
      }

      const actorId = (req as any).user?.id ?? null;
      await conn.query(
        `INSERT INTO audit_log (table_name, record_id, actor, action, new_values)
         VALUES ('promotions', ?, ?, 'PROMOTION_UPDATED', ?)`,
        [id, actorId ?? "admin", JSON.stringify(body)]
      );

      await conn.commit();
      clearApiCache();

      const updated = await fetchPromotionById(id);
      res.json({ success: true, data: updated });
    } catch (err: any) {
      await conn.rollback();
      res.status(500).json({
        success: false,
        error: logAndSafeMessage(req, err, "Failed to update promotion"),
      });
    } finally {
      conn.release();
    }
  }
);

// ── Admin: Quick status transition ───────────────────────────────────────────
router.patch(
  "/:id/status",
  ...adminOnly,
  validate(UpdatePromotionStatusSchema),
  async (req: Request, res: Response): Promise<void> => {
    try {
      const id = String(req.params.id);
      const { status } = req.body as { status: string };
      const [result] = (await pool.query(
        `UPDATE promotions SET status = ? WHERE id = ? AND deleted_at IS NULL`,
        [status, id]
      )) as [any, any];
      if (!result?.affectedRows) {
        res.status(404).json({ success: false, error: "Promotion not found" });
        return;
      }

      clearApiCache();
      const updated = await fetchPromotionById(id);
      res.json({ success: true, data: updated });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: logAndSafeMessage(req, err, "Failed to update promotion status"),
      });
    }
  }
);

// ── Admin: Soft-delete promotion ─────────────────────────────────────────────
router.delete("/:id", ...adminOnly, async (req: Request, res: Response): Promise<void> => {
  try {
    const id = String(req.params.id);
    const actorId = (req as any).user?.id ?? null;
    const [result] = (await pool.query(
      `UPDATE promotions SET deleted_at = NOW(), status = 'ended' WHERE id = ? AND deleted_at IS NULL`,
      [id]
    )) as [any, any];
    if (!result?.affectedRows) {
      res.status(404).json({ success: false, error: "Promotion not found" });
      return;
    }

    await pool.query(
      `INSERT INTO audit_log (table_name, record_id, actor, action)
       VALUES ('promotions', ?, ?, 'PROMOTION_DELETED')`,
      [id, actorId ?? "admin"]
    );

    clearApiCache();
    res.json({ success: true, data: { id } });
  } catch (err: any) {
    res.status(500).json({
      success: false,
      error: logAndSafeMessage(req, err, "Failed to delete promotion"),
    });
  }
});

// ── Admin: Broadcast / Post promotion to selected channels ───────────────────
router.post(
  "/:id/broadcast",
  ...adminOnly,
  validate(PromotionBroadcastSchema),
  async (req: Request, res: Response): Promise<void> => {
    try {
      const id = String(req.params.id);
      const promotion = await fetchPromotionById(id);
      if (!promotion) {
        res.status(404).json({ success: false, error: "Promotion not found" });
        return;
      }

      const actorId = (req as any).user?.id ?? null;
      const { channels, custom_message, only_opted_in_sms } = req.body;
      const results = await dispatchPromotionBroadcast({
        promotion,
        channels,
        sentBy: actorId,
        customMessage: custom_message,
        onlyOptedInSms: only_opted_in_sms,
      });

      await pool.query(
        `INSERT INTO audit_log (table_name, record_id, actor, action, new_values)
         VALUES ('promotions', ?, ?, 'PROMOTION_BROADCAST', ?)`,
        [id, actorId ?? "admin", JSON.stringify({ channels, results })]
      );

      res.json({ success: true, data: { results } });
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: logAndSafeMessage(req, err, "Failed to broadcast promotion"),
      });
    }
  }
);

export default router;
