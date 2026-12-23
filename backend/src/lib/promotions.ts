/**
 * src/lib/promotions.ts
 * Asella Organic — Server-side fixed discount evaluation & redemption helpers
 *
 * Security principle (matching ASE-2026-001):
 *   The client NEVER decides the discount amount. Both Website and Telegram
 *   Mini App order handlers call evaluatePromotionDiscount() inside the order
 *   DB transaction using catalogue-resolved item prices.
 */

import crypto from "crypto";
import type { PoolConnection, Pool } from "mysql2/promise";
import pool from "../config/db.js";
import { logger } from "./logger.js";

export type PromotionChannel = "website" | "tma";

export interface PromotionTarget {
  target_type: "product_group" | "product";
  target_id: string;
}

export interface PromotionRecord {
  id: string;
  title_en: string;
  title_am: string | null;
  title_or: string | null;
  subtitle_en: string | null;
  subtitle_am: string | null;
  subtitle_or: string | null;
  cta_label_en: string | null;
  cta_label_am: string | null;
  cta_label_or: string | null;
  cta_url: string | null;
  fixed_discount_amount: number;
  min_order_amount: number;
  applies_to_website: boolean;
  applies_to_tma: boolean;
  placement: "top_bar" | "hero_banner" | "both";
  banner_image_url: string | null;
  banner_theme: string;
  dismissible: boolean;
  priority: number;
  usage_limit: number | null;
  used_count: number;
  status: "draft" | "scheduled" | "active" | "paused" | "ended";
  start_at: string | null;
  end_at: string | null;
  created_at: string;
  updated_at: string;
  targets: PromotionTarget[];
}

export interface DiscountLineItem {
  product_id?: string | null;
  product_group_id?: string | null;
  quantity: number;
  unit_price: number;
}

export interface DiscountEvaluationResult {
  promotion: PromotionRecord | null;
  subtotal: number;
  eligibleSubtotal: number;
  discountAmount: number;
  netTotal: number;
  minOrderShortfall: number;
}

type Queryable = Pick<PoolConnection | Pool, "query">;

function toNumber(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function roundMoney(v: number): number {
  return Math.round(v * 100) / 100;
}

export function normalizePromotionRow(row: any, targets: PromotionTarget[] = []): PromotionRecord {
  return {
    id: String(row.id),
    title_en: String(row.title_en),
    title_am: row.title_am ?? null,
    title_or: row.title_or ?? null,
    subtitle_en: row.subtitle_en ?? null,
    subtitle_am: row.subtitle_am ?? null,
    subtitle_or: row.subtitle_or ?? null,
    cta_label_en: row.cta_label_en ?? null,
    cta_label_am: row.cta_label_am ?? null,
    cta_label_or: row.cta_label_or ?? null,
    cta_url: row.cta_url ?? null,
    fixed_discount_amount: roundMoney(toNumber(row.fixed_discount_amount)),
    min_order_amount: roundMoney(toNumber(row.min_order_amount)),
    applies_to_website: Boolean(row.applies_to_website),
    applies_to_tma: Boolean(row.applies_to_tma),
    placement: row.placement ?? "both",
    banner_image_url: row.banner_image_url ?? null,
    banner_theme: String(row.banner_theme || "forest"),
    dismissible: Boolean(row.dismissible),
    priority: Number(row.priority ?? 0),
    usage_limit: row.usage_limit === null || row.usage_limit === undefined ? null : Number(row.usage_limit),
    used_count: Number(row.used_count ?? 0),
    status: row.status ?? "draft",
    start_at: row.start_at ? new Date(row.start_at).toISOString() : null,
    end_at: row.end_at ? new Date(row.end_at).toISOString() : null,
    created_at: row.created_at ? new Date(row.created_at).toISOString() : new Date().toISOString(),
    updated_at: row.updated_at ? new Date(row.updated_at).toISOString() : new Date().toISOString(),
    targets,
  };
}

/** Public-safe view returned to storefront and Mini App clients. */
export function toPublicPromotion(p: PromotionRecord) {
  return {
    id: p.id,
    title_en: p.title_en,
    title_am: p.title_am,
    title_or: p.title_or,
    subtitle_en: p.subtitle_en,
    subtitle_am: p.subtitle_am,
    subtitle_or: p.subtitle_or,
    cta_label_en: p.cta_label_en,
    cta_label_am: p.cta_label_am,
    cta_label_or: p.cta_label_or,
    cta_url: p.cta_url,
    fixed_discount_amount: p.fixed_discount_amount,
    min_order_amount: p.min_order_amount,
    placement: p.placement,
    banner_image_url: p.banner_image_url,
    banner_theme: p.banner_theme,
    dismissible: p.dismissible,
    end_at: p.end_at,
    updated_at: p.updated_at,
    targets: p.targets,
  };
}

export async function loadPromotionTargets(
  conn: Queryable,
  promotionId: string
): Promise<PromotionTarget[]> {
  const [rows] = (await conn.query(
    `SELECT target_type, target_id
     FROM promotion_targets
     WHERE promotion_id = ?`,
    [promotionId]
  )) as [any[], any];
  return rows.map((r) => ({
    target_type: r.target_type === "product_group" ? "product_group" : "product",
    target_id: String(r.target_id),
  }));
}

export async function getActivePromotion(
  conn: Queryable,
  channel: PromotionChannel
): Promise<PromotionRecord | null> {
  const channelColumn = channel === "tma" ? "applies_to_tma" : "applies_to_website";
  const [rows] = (await conn.query(
    `SELECT *
     FROM promotions
     WHERE deleted_at IS NULL
       AND status = 'active'
       AND ${channelColumn} = 1
       AND (start_at IS NULL OR start_at <= NOW())
       AND (end_at IS NULL OR end_at > NOW())
       AND (usage_limit IS NULL OR used_count < usage_limit)
     ORDER BY priority DESC, updated_at DESC
     LIMIT 1`
  )) as [any[], any];

  if (!rows || rows.length === 0) return null;
  const targets = await loadPromotionTargets(conn, String(rows[0].id));
  return normalizePromotionRow(rows[0], targets);
}

/**
 * Pure calculation for unit tests and reusable discount evaluation.
 */
export function computeFixedDiscount(
  promotion: PromotionRecord | null,
  items: DiscountLineItem[]
): DiscountEvaluationResult {
  const subtotal = roundMoney(
    items.reduce((sum, item) => sum + Math.max(0, toNumber(item.quantity)) * Math.max(0, toNumber(item.unit_price)), 0)
  );

  if (!promotion || subtotal <= 0) {
    return {
      promotion,
      subtotal,
      eligibleSubtotal: 0,
      discountAmount: 0,
      netTotal: subtotal,
      minOrderShortfall: promotion ? Math.max(0, roundMoney(promotion.min_order_amount - subtotal)) : 0,
    };
  }

  let eligibleSubtotal = subtotal;
  if (promotion.targets && promotion.targets.length > 0) {
    const productIds = new Set(
      promotion.targets.filter((t) => t.target_type === "product").map((t) => t.target_id)
    );
    const groupIds = new Set(
      promotion.targets.filter((t) => t.target_type === "product_group").map((t) => t.target_id)
    );

    eligibleSubtotal = roundMoney(
      items.reduce((sum, item) => {
        const matchesProduct = Boolean(item.product_id && productIds.has(item.product_id));
        const matchesGroup = Boolean(item.product_group_id && groupIds.has(item.product_group_id));
        if (!matchesProduct && !matchesGroup) return sum;
        return sum + Math.max(0, toNumber(item.quantity)) * Math.max(0, toNumber(item.unit_price));
      }, 0)
    );
  }

  if (eligibleSubtotal <= 0 || eligibleSubtotal < promotion.min_order_amount) {
    return {
      promotion,
      subtotal,
      eligibleSubtotal,
      discountAmount: 0,
      netTotal: subtotal,
      minOrderShortfall: Math.max(0, roundMoney(promotion.min_order_amount - eligibleSubtotal)),
    };
  }

  const discountAmount = roundMoney(Math.min(promotion.fixed_discount_amount, eligibleSubtotal));
  const netTotal = roundMoney(Math.max(0, subtotal - discountAmount));

  return {
    promotion,
    subtotal,
    eligibleSubtotal,
    discountAmount,
    netTotal,
    minOrderShortfall: 0,
  };
}

/**
 * Resolves missing product_group_id values when a promotion targets product groups,
 * then computes the authoritative fixed discount.
 */
export async function evaluatePromotionDiscount(
  conn: Queryable,
  items: DiscountLineItem[],
  channel: PromotionChannel
): Promise<DiscountEvaluationResult> {
  const promotion = await getActivePromotion(conn, channel);
  if (!promotion) {
    return computeFixedDiscount(null, items);
  }

  const needsGroupLookup =
    promotion.targets.some((t) => t.target_type === "product_group") &&
    items.some((i) => i.product_id && !i.product_group_id);

  let enrichedItems = items;
  if (needsGroupLookup) {
    const productIds = Array.from(
      new Set(items.map((i) => i.product_id).filter((id): id is string => Boolean(id)))
    );
    if (productIds.length > 0) {
      const placeholders = productIds.map(() => "?").join(",");
      const [rows] = (await conn.query(
        `SELECT id, product_group_id FROM products WHERE id IN (${placeholders})`,
        productIds
      )) as [any[], any];
      const groupMap = new Map<string, string | null>(
        rows.map((r) => [String(r.id), r.product_group_id ? String(r.product_group_id) : null])
      );
      enrichedItems = items.map((item) => ({
        ...item,
        product_group_id:
          item.product_group_id ?? (item.product_id ? groupMap.get(item.product_id) ?? null : null),
      }));
    }
  }

  return computeFixedDiscount(promotion, enrichedItems);
}

/**
 * Atomically consumes 1 redemption slot inside the order transaction and writes
 * the audit row. Returns true if the slot was reserved, false if usage_limit
 * was exhausted concurrently.
 */
export async function reservePromotionRedemption(
  conn: PoolConnection,
  params: {
    promotionId: string;
    orderId: string;
    customerId: string | null;
    chatId?: number | null;
    channel: PromotionChannel;
    subtotalAmount: number;
    discountAmount: number;
  }
): Promise<boolean> {
  if (params.discountAmount <= 0) return false;

  const [updateResult] = (await conn.query(
    `UPDATE promotions
        SET used_count = used_count + 1
      WHERE id = ?
        AND deleted_at IS NULL
        AND status = 'active'
        AND (usage_limit IS NULL OR used_count < usage_limit)`,
    [params.promotionId]
  )) as [any, any];

  if (!updateResult?.affectedRows) {
    return false;
  }

  await conn.query(
    `INSERT INTO promotion_redemptions
       (id, promotion_id, order_id, customer_id, chat_id, channel, subtotal_amount, discount_amount)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      crypto.randomUUID(),
      params.promotionId,
      params.orderId,
      params.customerId,
      params.chatId ?? null,
      params.channel,
      params.subtotalAmount,
      params.discountAmount,
    ]
  );

  return true;
}

/**
 * Cron tick (every minute, EAT): automatically promotes scheduled campaigns
 * when start_at arrives and ends active campaigns when end_at passes.
 */
export async function syncPromotionSchedules(): Promise<{
  activated: number;
  ended: number;
}> {
  try {
    const [activateRes] = (await pool.query(
      `UPDATE promotions
          SET status = 'active'
        WHERE deleted_at IS NULL
          AND status = 'scheduled'
          AND start_at IS NOT NULL
          AND start_at <= NOW()
          AND (end_at IS NULL OR end_at > NOW())`
    )) as [any, any];

    const [endRes] = (await pool.query(
      `UPDATE promotions
          SET status = 'ended'
        WHERE deleted_at IS NULL
          AND status IN ('active', 'scheduled')
          AND end_at IS NOT NULL
          AND end_at <= NOW()`
    )) as [any, any];

    const activated = Number(activateRes?.affectedRows ?? 0);
    const ended = Number(endRes?.affectedRows ?? 0);
    if (activated > 0 || ended > 0) {
      logger.info("[promotions] schedule sync completed", { activated, ended });
    }
    return { activated, ended };
  } catch (err: any) {
    logger.warn("[promotions] schedule sync failed", { error: err?.message ?? String(err) });
    return { activated: 0, ended: 0 };
  }
}
