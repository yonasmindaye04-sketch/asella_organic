/**
 * src/lib/promotionNotifier.ts
 * Asella Organic — Multi-channel notifier & posting dispatcher for promotions
 *
 * Channels:
 *   • tma_bell         — Inserts into existing `customer_notifications` table
 *   • telegram_channel — Posts banner + caption + CTA button to TELEGRAM_PROMO_CHANNEL_ID
 *   • telegram_dm      — Throttled direct message to linked Telegram customers
 *   • sms              — Queues via existing `enqueueSms()` (respects opt-out rules)
 */

import crypto from "crypto";
import pool from "../config/db.js";
import { logger } from "./logger.js";
import {
  escapeMarkdown,
  sendPhotoWithButtons,
  sendWithButtons,
  sendSimpleMessage,
} from "./telegram.js";
import { enqueueSms } from "./smsQueue.js";
import type { PromotionRecord } from "./promotions.js";

export type BroadcastChannel = "tma_bell" | "telegram_channel" | "telegram_dm" | "sms";

export interface BroadcastResult {
  channel: BroadcastChannel;
  broadcastId: string;
  status: "sent" | "failed";
  recipientCount: number;
  error?: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatExpiry(endAt: string | null): string | null {
  if (!endAt) return null;
  const d = new Date(endAt);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "Africa/Addis_Ababa",
  });
}

function buildPlainPromoMessage(promo: PromotionRecord, customMessage?: string): string {
  const parts: string[] = [];
  parts.push(`${promo.title_en} — Save ETB ${promo.fixed_discount_amount.toLocaleString()}!`);
  if (promo.title_am) parts.push(promo.title_am);
  if (customMessage) {
    parts.push(customMessage);
  } else if (promo.subtitle_en) {
    parts.push(promo.subtitle_en);
  }
  if (promo.min_order_amount > 0) {
    parts.push(`On orders of ETB ${promo.min_order_amount.toLocaleString()} or more.`);
  }
  const expiry = formatExpiry(promo.end_at);
  if (expiry) {
    parts.push(`Valid until ${expiry}.`);
  }
  return parts.join("\n");
}

function buildTelegramMarkdown(promo: PromotionRecord, customMessage?: string): string {
  const lines: string[] = [];
  lines.push(`*${escapeMarkdown(promo.title_en)}*`);
  if (promo.title_am) {
    lines.push(`${escapeMarkdown(promo.title_am)}`);
  }
  lines.push(``);
  lines.push(`Save *ETB ${promo.fixed_discount_amount.toLocaleString()}* automatically at checkout!`);
  if (promo.min_order_amount > 0) {
    lines.push(`Minimum order: *ETB ${promo.min_order_amount.toLocaleString()}*`);
  }
  const body = customMessage || promo.subtitle_en;
  if (body) {
    lines.push(``);
    lines.push(escapeMarkdown(body));
  }
  const expiry = formatExpiry(promo.end_at);
  if (expiry) {
    lines.push(``);
    lines.push(`Offer valid until: *${escapeMarkdown(expiry)}*`);
  }
  return lines.join("\n");
}

function buildShopButtons(promo: PromotionRecord) {
  const buttons: Array<Array<{ text: string; url?: string; web_app?: { url: string } }>> = [];
  const label = promo.cta_label_en || "Shop Now";
  const miniAppUrl = process.env.TELEGRAM_MINIAPP_URL?.trim();
  const botUsername = process.env.TELEGRAM_BOT_USERNAME?.trim().replace(/^@/, "");

  if (botUsername) {
    buttons.push([{ text: `🛍 ${label}`, url: `https://t.me/${botUsername}?startapp=promo` }]);
  } else if (miniAppUrl) {
    buttons.push([{ text: `🛍 ${label}`, url: miniAppUrl }]);
  }
  return buttons;
}

async function createBroadcastLog(
  promotionId: string,
  channel: BroadcastChannel,
  sentBy: string | null
): Promise<string> {
  const id = crypto.randomUUID();
  await pool.query(
    `INSERT INTO promotion_broadcasts (id, promotion_id, channel, status, sent_by)
     VALUES (?, ?, ?, 'sending', ?)`,
    [id, promotionId, channel, sentBy]
  );
  return id;
}

async function finalizeBroadcastLog(
  id: string,
  status: "sent" | "failed",
  recipientCount: number,
  errorMessage?: string
): Promise<void> {
  await pool.query(
    `UPDATE promotion_broadcasts
        SET status = ?,
            recipient_count = ?,
            error_message = ?,
            sent_at = IF(? = 'sent', NOW(), sent_at)
      WHERE id = ?`,
    [status, recipientCount, errorMessage ? errorMessage.slice(0, 500) : null, status, id]
  );
}

async function sendTmaBell(
  promo: PromotionRecord,
  sentBy: string | null,
  customMessage?: string
): Promise<BroadcastResult> {
  const broadcastId = await createBroadcastLog(promo.id, "tma_bell", sentBy);
  try {
    const [rows] = (await pool.query(
      `SELECT DISTINCT telegram_chat_id
       FROM customers
       WHERE telegram_chat_id IS NOT NULL`
    )) as [any[], any];

    const chatIds = rows
      .map((r) => Number(r.telegram_chat_id))
      .filter((id) => Number.isFinite(id) && id > 0);

    const title = `${promo.title_en} (-ETB ${promo.fixed_discount_amount.toLocaleString()})`;
    const body =
      customMessage ||
      [
        promo.subtitle_en,
        promo.min_order_amount > 0
          ? `Orders of ETB ${promo.min_order_amount.toLocaleString()}+ save ETB ${promo.fixed_discount_amount.toLocaleString()} automatically.`
          : `Save ETB ${promo.fixed_discount_amount.toLocaleString()} automatically on your next order.`,
      ]
        .filter(Boolean)
        .join(" ");

    let inserted = 0;
    const chunkSize = 200;
    for (let i = 0; i < chatIds.length; i += chunkSize) {
      const chunk = chatIds.slice(i, i + chunkSize);
      const values = chunk.map(() => "(?, NULL, 'promotion', ?, ?)").join(", ");
      const params: Array<string | number | null> = [];
      for (const chatId of chunk) {
        params.push(chatId, title, body);
      }
      await pool.query(
        `INSERT INTO customer_notifications (chat_id, order_id, type, title, body)
         VALUES ${values}`,
        params
      );
      inserted += chunk.length;
    }

    await finalizeBroadcastLog(broadcastId, "sent", inserted);
    return { channel: "tma_bell", broadcastId, status: "sent", recipientCount: inserted };
  } catch (err: any) {
    const msg = err?.message ?? String(err);
    await finalizeBroadcastLog(broadcastId, "failed", 0, msg);
    return { channel: "tma_bell", broadcastId, status: "failed", recipientCount: 0, error: msg };
  }
}

async function sendTelegramChannel(
  promo: PromotionRecord,
  sentBy: string | null,
  customMessage?: string
): Promise<BroadcastResult> {
  const broadcastId = await createBroadcastLog(promo.id, "telegram_channel", sentBy);
  const channelId = process.env.TELEGRAM_PROMO_CHANNEL_ID?.trim();
  if (!channelId) {
    const msg = "TELEGRAM_PROMO_CHANNEL_ID is not configured on the server.";
    await finalizeBroadcastLog(broadcastId, "failed", 0, msg);
    return { channel: "telegram_channel", broadcastId, status: "failed", recipientCount: 0, error: msg };
  }

  try {
    const caption = buildTelegramMarkdown(promo, customMessage);
    const buttons = buildShopButtons(promo);
    const imageUrl = promo.banner_image_url?.trim();

    let res: any;
    if (imageUrl && /^https?:\/\//i.test(imageUrl)) {
      res = await sendPhotoWithButtons(channelId, imageUrl, caption, buttons);
    } else if (buttons.length > 0) {
      res = await sendWithButtons(channelId, caption, buttons);
    } else {
      res = await sendSimpleMessage(channelId, caption);
    }

    if (!res?.ok) {
      const msg = String(res?.description ?? "Failed to post to Telegram channel");
      await finalizeBroadcastLog(broadcastId, "failed", 0, msg);
      return { channel: "telegram_channel", broadcastId, status: "failed", recipientCount: 0, error: msg };
    }

    await finalizeBroadcastLog(broadcastId, "sent", 1);
    return { channel: "telegram_channel", broadcastId, status: "sent", recipientCount: 1 };
  } catch (err: any) {
    const msg = err?.message ?? String(err);
    await finalizeBroadcastLog(broadcastId, "failed", 0, msg);
    return { channel: "telegram_channel", broadcastId, status: "failed", recipientCount: 0, error: msg };
  }
}

async function sendTelegramDm(
  promo: PromotionRecord,
  sentBy: string | null,
  customMessage?: string
): Promise<BroadcastResult> {
  const broadcastId = await createBroadcastLog(promo.id, "telegram_dm", sentBy);
  if (!process.env.TELEGRAM_BOT_TOKEN?.trim()) {
    const msg = "TELEGRAM_BOT_TOKEN is not configured on the server.";
    await finalizeBroadcastLog(broadcastId, "failed", 0, msg);
    return { channel: "telegram_dm", broadcastId, status: "failed", recipientCount: 0, error: msg };
  }

  try {
    const [rows] = (await pool.query(
      `SELECT DISTINCT telegram_chat_id
       FROM customers
       WHERE telegram_chat_id IS NOT NULL`
    )) as [any[], any];

    const chatIds = rows
      .map((r) => Number(r.telegram_chat_id))
      .filter((id) => Number.isFinite(id) && id > 0);

    const text = buildTelegramMarkdown(promo, customMessage);
    const buttons = buildShopButtons(promo);

    let sentCount = 0;
    for (const chatId of chatIds) {
      try {
        const res =
          buttons.length > 0
            ? await sendWithButtons(chatId, text, buttons)
            : await sendSimpleMessage(chatId, text);
        if (res?.ok) sentCount += 1;
      } catch (err: any) {
        logger.warn("[promotions] telegram_dm failed for recipient", {
          chatId,
          error: err?.message ?? String(err),
        });
      }
      // Respect Telegram's ~25 msgs/sec broadcast ceiling
      if (process.env.NODE_ENV !== "test") {
        await sleep(45);
      }
    }

    await finalizeBroadcastLog(broadcastId, "sent", sentCount);
    return { channel: "telegram_dm", broadcastId, status: "sent", recipientCount: sentCount };
  } catch (err: any) {
    const msg = err?.message ?? String(err);
    await finalizeBroadcastLog(broadcastId, "failed", 0, msg);
    return { channel: "telegram_dm", broadcastId, status: "failed", recipientCount: 0, error: msg };
  }
}

async function sendSmsBroadcast(
  promo: PromotionRecord,
  sentBy: string | null,
  customMessage?: string,
  onlyOptedIn = true
): Promise<BroadcastResult> {
  const broadcastId = await createBroadcastLog(promo.id, "sms", sentBy);
  try {
    const whereConsent = onlyOptedIn ? "AND sms_consent = 1" : "";
    let rows: any[] = [];
    try {
      const [res] = (await pool.query(
        `SELECT id, name, phone
         FROM customers
         WHERE phone IS NOT NULL AND TRIM(phone) <> '' ${whereConsent}`
      )) as [any[], any];
      rows = res;
    } catch {
      // Fallback if sms_consent column does not exist on older DBs
      const [res] = (await pool.query(
        `SELECT id, name, phone
         FROM customers
         WHERE phone IS NOT NULL AND TRIM(phone) <> ''`
      )) as [any[], any];
      rows = res;
    }

    const body = buildPlainPromoMessage(promo, customMessage);
    let queuedCount = 0;

    for (const customer of rows) {
      const queued = await enqueueSms({
        category: "broadcast",
        to: String(customer.phone),
        body,
        customerId: customer.id ? String(customer.id) : null,
        customerName: customer.name ? String(customer.name) : null,
      });
      if (queued.status === "queued") {
        queuedCount += 1;
      }
    }

    await finalizeBroadcastLog(broadcastId, "sent", queuedCount);
    return { channel: "sms", broadcastId, status: "sent", recipientCount: queuedCount };
  } catch (err: any) {
    const msg = err?.message ?? String(err);
    await finalizeBroadcastLog(broadcastId, "failed", 0, msg);
    return { channel: "sms", broadcastId, status: "failed", recipientCount: 0, error: msg };
  }
}

export async function dispatchPromotionBroadcast(params: {
  promotion: PromotionRecord;
  channels: BroadcastChannel[];
  sentBy: string | null;
  customMessage?: string;
  onlyOptedInSms?: boolean;
}): Promise<BroadcastResult[]> {
  const results: BroadcastResult[] = [];
  for (const channel of Array.from(new Set(params.channels))) {
    if (channel === "tma_bell") {
      results.push(await sendTmaBell(params.promotion, params.sentBy, params.customMessage));
    } else if (channel === "telegram_channel") {
      results.push(await sendTelegramChannel(params.promotion, params.sentBy, params.customMessage));
    } else if (channel === "telegram_dm") {
      results.push(await sendTelegramDm(params.promotion, params.sentBy, params.customMessage));
    } else if (channel === "sms") {
      results.push(
        await sendSmsBroadcast(
          params.promotion,
          params.sentBy,
          params.customMessage,
          params.onlyOptedInSms ?? true
        )
      );
    }
  }
  return results;
}
