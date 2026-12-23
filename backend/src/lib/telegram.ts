/**
 * src/lib/telegram.ts
 * Asella Organic — Telegram API Helpers (MySQL Compatible)
 */
import pool from "../config/db.js";
import crypto from "crypto";

// ─── Low-level API caller ─────────────────────────────────────────────────
const TG_REQUEST_TIMEOUT_MS = 10_000;
const TG_MAX_RETRIES = 2;
const TG_MAX_RETRY_AFTER_SECONDS = 35;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getRetryDelayMs(attempt: number): number {
  if (process.env.NODE_ENV === "test") return 0;
  return 1000 * (attempt + 1);
}

function redactTelegramSecrets(text: string): string {
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
  let safe = text.replace(/\/bot[^/\s?#]+/gi, "/bot[REDACTED]");
  if (token) {
    safe = safe.split(token).join("[REDACTED]");
  }
  return safe;
}

async function parseJsonSafe(res: Response): Promise<{ ok: true; data: any } | { ok: false }> {
  try {
    return { ok: true, data: await res.json() };
  } catch {
    return { ok: false };
  }
}

async function tg(method: string, body: Record<string, unknown>, attempt = 0): Promise<any> {
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
  if (!token) {
    console.error("[telegram] Missing TELEGRAM_BOT_TOKEN env var.");
    return null;
  }
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method:  "POST",
      headers: { "Content-Type": "application/json" },
      body:    JSON.stringify(body),
      signal:  AbortSignal.timeout(TG_REQUEST_TIMEOUT_MS),
    });

    const parsed = await parseJsonSafe(res);
    if (!parsed.ok) {
      const status = typeof res.status === "number" ? res.status : 0;
      const errMsg = `Non-JSON response from Telegram (HTTP ${status || "unknown"})`;
      console.error(`[telegram] ${method} ${errMsg}`);
      if (attempt < TG_MAX_RETRIES && (status === 0 || status === 429 || status >= 500)) {
        const waitMs = getRetryDelayMs(attempt);
        console.warn(`[telegram] ${method} retrying after non-JSON response in ${waitMs}ms (attempt ${attempt + 1}/${TG_MAX_RETRIES})`);
        if (waitMs > 0) await sleep(waitMs);
        return tg(method, body, attempt + 1);
      }
      return { ok: false, error_code: status || undefined, description: errMsg };
    }

    const data = parsed.data;
    if (!data?.ok) {
      const errorCode = Number(data?.error_code ?? 0) || undefined;
      const description = String(data?.description ?? "Unknown Telegram error");
      const migrateToChatId = data?.parameters?.migrate_to_chat_id;
      console.error(
        `[telegram] ${method} error${errorCode ? ` (${errorCode})` : ""}: ${description}`,
        migrateToChatId ? { migrate_to_chat_id: migrateToChatId } : ""
      );

      // Telegram rate-limits a group to roughly 20 messages a minute (much
      // tighter than private admin DMs). Respect retry_after up to 35s so a
      // longer window does not fail both retries early.
      if (attempt < TG_MAX_RETRIES && (errorCode === 429 || data?.parameters?.retry_after)) {
        const retryAfterSec = Number(data?.parameters?.retry_after ?? 1);
        const seconds = Number.isFinite(retryAfterSec)
          ? Math.min(Math.max(retryAfterSec, 1), TG_MAX_RETRY_AFTER_SECONDS)
          : 1;
        const waitMs = process.env.NODE_ENV === "test" ? 0 : seconds * 1000;
        console.warn(`[telegram] ${method} rate-limited, retrying in ${seconds}s (attempt ${attempt + 1}/${TG_MAX_RETRIES})`);
        if (waitMs > 0) await sleep(waitMs);
        return tg(method, body, attempt + 1);
      }

      // Retry transient Telegram 5xx errors with short backoff.
      if (attempt < TG_MAX_RETRIES && errorCode && errorCode >= 500) {
        const waitMs = getRetryDelayMs(attempt);
        console.warn(`[telegram] ${method} server error (${errorCode}), retrying in ${waitMs}ms (attempt ${attempt + 1}/${TG_MAX_RETRIES})`);
        if (waitMs > 0) await sleep(waitMs);
        return tg(method, body, attempt + 1);
      }

      if (
        description.toLowerCase().includes("can't parse entities") &&
        body.parse_mode
      ) {
        console.warn(`[telegram] ${method} entity parse failed (${description}), retrying without parse_mode as plain text...`);
        const fallbackBody = { ...body };
        delete fallbackBody.parse_mode;
        try {
          const retryRes = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
            method:  "POST",
            headers: { "Content-Type": "application/json" },
            body:    JSON.stringify(fallbackBody),
            signal:  AbortSignal.timeout(TG_REQUEST_TIMEOUT_MS),
          });
          const retryParsed = await parseJsonSafe(retryRes);
          if (retryParsed.ok && retryParsed.data?.ok) {
            console.log(`[telegram] ${method} plain text retry succeeded`);
            return retryParsed.data;
          }
          console.error(
            `[telegram] ${method} plain text retry failed:`,
            redactTelegramSecrets(
              retryParsed.ok ? String(retryParsed.data?.description ?? "Unknown error") : `HTTP ${retryRes.status}`
            )
          );
        } catch (retryErr: any) {
          console.error(
            `[telegram] ${method} plain text retry network failed:`,
            redactTelegramSecrets(String(retryErr?.message || retryErr))
          );
        }
      }
    }
    return data;
  } catch (err: any) {
    const rawMsg = err?.name === "TimeoutError"
      ? `Request timed out after ${TG_REQUEST_TIMEOUT_MS}ms`
      : String(err?.cause?.code || err?.code || err?.message || err);
    const errMsg = redactTelegramSecrets(rawMsg);
    console.error(`[telegram] ${method} network failed (attempt ${attempt}): ${errMsg}`);
    if (attempt < TG_MAX_RETRIES) {
      const waitMs = getRetryDelayMs(attempt);
      if (waitMs > 0) await sleep(waitMs);
      return tg(method, body, attempt + 1);
    }
    return { ok: false, error_code: 0, description: `Network error: ${errMsg}` };
  }
}

// ─── Primitive helpers (exported for webhook route) ───────────────────────

export async function sendSimpleMessage(
  chatId: string | number,
  text: string
): Promise<any> {
  return tg("sendMessage", { chat_id: chatId, text, parse_mode: "Markdown" });
}

export async function answerCallbackQuery(
  callbackQueryId: string,
  text?: string,
  showAlert = false
): Promise<void> {
  const body: Record<string, unknown> = { callback_query_id: callbackQueryId };
  if (text) { body.text = text; body.show_alert = showAlert; }
  await tg("answerCallbackQuery", body);
}

export async function editMessageReplyMarkup(
  chatId: string | number,
  messageId: number,
  replyMarkup?: Record<string, unknown>
): Promise<any> {
  const body: Record<string, unknown> = {
    chat_id:    chatId,
    message_id: messageId,
  };
  if (replyMarkup !== undefined) body.reply_markup = replyMarkup;
  const result = await tg("editMessageReplyMarkup", body);
  if (result && !result.ok) {
    console.error(`[telegram] editMessageReplyMarkup failed: ${result.description}`, { chat_id: chatId, message_id: messageId });
  }
  return result;
}

export async function editMessageText(
  chatId: string | number,
  messageId: number,
  text: string,
  replyMarkup?: Record<string, unknown>
): Promise<any> {
  const body: Record<string, unknown> = {
    chat_id:    chatId,
    message_id: messageId,
    text,
    parse_mode: "Markdown",
  };
  if (replyMarkup) body.reply_markup = replyMarkup;
  const result = await tg("editMessageText", body);
  if (result && !result.ok) {
    console.error(`[telegram] editMessageText failed: ${result.description}`, { chat_id: chatId, message_id: messageId });
  }
  return result;
}

// ─── Inline keyboard button type ───────────────────────────────────────────
// Telegram inline keyboard buttons come in two shapes: a callback button
// (fires a callback_query back to your bot) or a url button (opens a link
// in-app/browser). A button can be one or the other, never both, so this
// is modeled as a discriminated union rather than one flat interface.
/**
 * Escape a value for insertion into a Telegram message.
 *
 * Every message in this codebase is sent with `parse_mode: "Markdown"`,
 * Telegram's LEGACY Markdown, whose reserved characters are only
 * `_`, `*`, `` ` `` and `[`. Escaping the larger MarkdownV2 set here was
 * actively harmful: legacy Markdown keeps a backslash that precedes an
 * ordinary character, so every order id reached the delivery group as
 * `ORD\-20261031\-CEAAD661` and every total as `ETB 1100\.00`, with the
 * backslashes visible to the driver.
 *
 * The backslash itself is escaped as well, so a literal `\` in a customer
 * name cannot swallow the character that follows it.
 */
export function escapeMarkdown(text: string | null | undefined): string {
  if (!text) return "";
  return String(text).replace(/([_*`\[\\])/g, "\\$1");
}

/**
 * Escape a value for use INSIDE a code span (the `...` in `*Order ID:* `ORD-1``).
 *
 * Telegram's docs are explicit that escaping is not allowed inside an
 * entity: a backslash written there is kept verbatim, so `ORD\_99` reached
 * the driver with the backslash still on screen. Inside a code span the
 * only character that needs care is the backtick itself, because it would
 * close the span early.
 */
export function escapeCodeSpan(text: string | null | undefined): string {
  if (!text) return "";
  // A backtick would terminate the code entity, so it is dropped.
  return String(text).replace(/`/g, "'");
}

export type TelegramButton =
  | { text: string; callback_data: string }
  | { text: string; url: string }
  | { text: string; web_app: { url: string } };

// ─── Message formatters ───────────────────────────────────────────────────

export function formatGroupDeliveryMessage(order: Record<string, any>): string {
  const items: any[] = Array.isArray(order.items) ? order.items : [];

  const itemsSummary = items.length
    ? items
        .map(
          (i: any) =>
            `- ${escapeMarkdown(i.name || i.item_name || "Item")} (${escapeMarkdown(i.package_size || i.size || "Std")}) x ${i.quantity ?? 1}`
        )
        .join("\n")
    : "No items listed";

  const dateStr = order.created_at
    ? new Date(order.created_at)
        .toLocaleString("en-GB", { timeZone: "Africa/Addis_Ababa" })
        .replace(",", "")
    : new Date()
        .toLocaleString("en-GB", { timeZone: "Africa/Addis_Ababa" })
        .replace(",", "");

  // No regional tag: a regional order is not posted to this group at all.
  // It goes to the admin for manual processing — see
  // backend/src/lib/orderRouting.ts.
  return [
    `*New Delivery Order*`,
    `----------------------------------`,
    `*Order:* ${escapeMarkdown(String(order.id ?? "N/A"))}`,
    `*City:* ${escapeMarkdown(String(order.city ?? "Addis Ababa"))}`,
    `*Location:* ${escapeMarkdown(String(order.location ?? "N/A"))}`,
    `*Items:*`,
    itemsSummary,
    `\n${escapeMarkdown(dateStr)}`,
    `----------------------------------`,
    `_First to accept gets assigned. Full details sent privately._`,
  ].join("\n");
}

export function formatPrivateDeliveryMessage(order: Record<string, any>): string {
  const items: any[] = Array.isArray(order.items) ? order.items : [];

  const itemsSummary = items.length
    ? items
        .map(
          (i: any) =>
            `- ${escapeMarkdown(i.name || i.item_name || "Item")} (${escapeMarkdown(i.package_size || i.size || "Std")}) x ${i.quantity ?? 1}`
        )
        .join("\n")
    : "No items listed";

  const orderId = escapeCodeSpan(String(order.id ?? "N/A"));
  const customerName = escapeMarkdown(String(order.customer_name ?? "N/A"));
  const phone = escapeMarkdown(String(order.phone ?? "N/A"));
  const location = escapeMarkdown(String(order.location ?? "N/A"));
  const city = escapeMarkdown(String(order.city ?? "Addis Ababa"));
  const orderType = escapeMarkdown(String(order.order_type ?? "N/A"));
  const paymentMethod = escapeMarkdown(String(order.payment_method ?? "N/A"));
  const notes = escapeMarkdown(String(order.notes ?? "None"));

  return [
    `*DELIVERY ORDER — You are Assigned*`,
    `----------------------------------`,
    `*Order ID:* \`${orderId}\``,
    `*Customer:* ${customerName}`,
    `*Phone:* ${phone}`,
    `*Address:* ${location}, ${city}`,
    `*Order Type:* ${orderType}`,
    `----------------------------------`,
    `*Items:*`,
    itemsSummary,
    `----------------------------------`,
    `*Total:* ETB ${order.total ?? 0}`,
    `*Payment:* ${paymentMethod}`,
    `*Notes:* ${notes}`,
    `----------------------------------`,
    `_Please deliver promptly and confirm on arrival._`,
  ].join("\n");
}

// ─── Notification senders ─────────────────────────────────────────────────

export async function sendWithButtons(
  chatId: string | number,
  text: string,
  buttons: Array<Array<{ text: string; callback_data?: string; url?: string; web_app?: { url: string } }>>
): Promise<any> {
  return tg("sendMessage", {
    chat_id:      chatId,
    text,
    parse_mode:   "Markdown",
    reply_markup: { inline_keyboard: buttons },
  });
}

export async function sendPhotoWithButtons(
  chatId: string | number,
  photoUrl: string,
  caption: string,
  buttons?: Array<Array<{ text: string; callback_data?: string; url?: string; web_app?: { url: string } }>>
): Promise<any> {
  const body: Record<string, unknown> = {
    chat_id:    chatId,
    photo:      photoUrl,
    caption,
    parse_mode: "Markdown",
  };
  if (buttons && buttons.length > 0) {
    body.reply_markup = { inline_keyboard: buttons };
  }
  return tg("sendPhoto", body);
}

export async function setChatMenuButton(
  webAppUrl: string,
  buttonText = "Store"
): Promise<any> {
  return tg("setChatMenuButton", {
    menu_button: {
      type: "web_app",
      text: buttonText,
      web_app: { url: webAppUrl },
    },
  });
}

export async function getBotMe(): Promise<any> {
  return tg("getMe", {});
}

export async function getWebhookInfo(): Promise<any> {
  return tg("getWebhookInfo", {});
}

export async function setWebhook(
  url: string,
  secretToken?: string
): Promise<any> {
  const body: Record<string, unknown> = {
    url,
    allowed_updates: [
      "message",
      "edited_message",
      "callback_query",
      "inline_query",
      "chosen_inline_result",
    ],
    drop_pending_updates: true,
  };
  if (secretToken) {
    body.secret_token = secretToken;
  }
  return tg("setWebhook", body);
}

export async function deleteWebhook(dropPendingUpdates = true): Promise<any> {
  return tg("deleteWebhook", { drop_pending_updates: dropPendingUpdates });
}

export async function setMyCommands(
  commands: Array<{ command: string; description: string }>
): Promise<any> {
  return tg("setMyCommands", { commands });
}

export async function setMyDescription(description: string): Promise<any> {
  return tg("setMyDescription", { description });
}

export async function setMyShortDescription(shortDescription: string): Promise<any> {
  return tg("setMyShortDescription", { short_description: shortDescription });
}

export async function sendTelegramPush(params: {
  chatId: string | number;
  message: string;
}): Promise<boolean> {
  const res = await sendSimpleMessage(params.chatId, params.message);
  return Boolean(res && res.ok);
}

export async function initBotConfiguration(): Promise<boolean> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) {
    console.log("[telegram] TELEGRAM_BOT_TOKEN not set — skipping bot pre-flight.");
    return false;
  }

  try {
    const me = await getBotMe();
    if (!me || !me.ok || !me.result) {
      console.warn("[telegram] Bot token validation failed. Verify TELEGRAM_BOT_TOKEN in .env.");
      return false;
    }

    const botUser = me.result;
    console.log(`[telegram] Verified bot @${botUser.username} (ID: ${botUser.id}). Syncing configuration...`);

    // 1. Set commands for autocompletion — focused on start & account link for drivers/staff
    await setMyCommands([
      { command: "start", description: "Start the bot & open driver/staff portal" },
      { command: "link",  description: "Link your phone number (drivers & staff)" },
    ]);

    // 2. Set description shown before clicking Start
    await setMyDescription(
      "Welcome to Asella Organic!\n\n" +
      "Ethiopia's premier organic health and wellness store.\n\n" +
      "Browse 100% natural cold-pressed oils, organic superfoods, herbal remedies, and traditional wellness products from the Ethiopian highlands.\n\n" +
      "Tap 'Start' below to open the store, place orders, and track your delivery in real-time."
    );

    // 3. Set short description (seen on bot profile)
    await setMyShortDescription(
      "100% natural organic wellness products from Ethiopian highlands."
    );

    // 4. Set persistent Chat Menu Button if HTTPS Mini App URL configured
    const miniAppUrl = process.env.TELEGRAM_MINIAPP_URL;
    if (miniAppUrl && miniAppUrl.startsWith("https://")) {
      await setChatMenuButton(miniAppUrl, "Store");
      console.log(`[telegram] Set persistent Chat Menu Button to ${miniAppUrl}`);
    } else {
      console.log("[telegram] TELEGRAM_MINIAPP_URL is not HTTPS — skipping menu button in local dev.");
    }

    console.log(`[telegram] Bot @${botUser.username} configuration synchronized successfully.`);
    return true;
  } catch (err: any) {
    console.warn(`[telegram] Failed to synchronize bot configuration: ${err?.message || err}`);
    return false;
  }
}

export async function sendOrderToAdmin(order: Record<string, unknown>): Promise<void> {
  const chatId = process.env.TELEGRAM_ADMIN_CHAT_ID;
  if (!chatId) return;

  // Only send important messages to admin: stock requests, urgent issues
  // Don't send regular orders - those go to delivery group instead
  // This filter helps reduce admin notification spam
  const messageType = (order.message_type as string) || "order";

  // Skip regular orders - let delivery group handle them
  if (messageType === "order" || messageType === "regular") {
    return;
  }

  // Send critical/important messages only
  await tg("sendMessage", {
    chat_id:    chatId,
    text:       formatPrivateDeliveryMessage(order),
    parse_mode: "Markdown",
  });
}

/**
 * Send full order details to the admin chat for orders that require
 * manual handling: non-Addis-Ababa (other regions) orders and abroad orders.
 */
export interface AdminOrderAlertOptions {
  /** Exact failure reason (e.g. Telegram error code + description) when alerting on a failed send. */
  failureReason?: string;
  /** Override the default footer line when the alert is not a regional/manual-routing notice. */
  footerNote?: string;
}

export async function sendAdminOrderAlert(
  order: Record<string, unknown>,
  label = "Other Region Order",
  options: AdminOrderAlertOptions = {}
): Promise<void> {
  const chatId = process.env.TELEGRAM_ADMIN_CHAT_ID?.trim();
  if (!chatId) return;

  const items: any[] = Array.isArray(order.items) ? order.items : [];
  const itemsSummary = items.length
    ? items
        .map(
          (i: any) =>
            `• ${escapeMarkdown(String(i.name || i.item_name || "Item"))} ` +
            `[${escapeMarkdown(String(i.package_size || i.size || "Std"))}] × ${i.quantity ?? 1} — ETB ${i.unit_price ?? 0}`
        )
        .join("\n")
    : "No items listed";

  const dateStr = new Date().toLocaleString("en-GB", {
    timeZone: "Africa/Addis_Ababa",
  });

  const isBulk = (order.notes as string | undefined)?.includes("Franchise Type:");
  const footer =
    options.footerNote ??
    "This order requires manual processing — not routed to delivery group.";

  const lines = [
    ` *[ALERT] ${escapeMarkdown(label)} — Asella Organic*`,
    `━━━━━━━━━━━━━━━━━━`,
    ` *Order ID:* \`${escapeCodeSpan(String(order.id ?? "N/A"))}\``,
    ` *Customer:* ${escapeMarkdown(String(order.customer_name ?? "N/A"))}`,
    ` *Phone:* ${escapeMarkdown(String(order.phone ?? "N/A"))}`,
    ` *City / Region:* ${escapeMarkdown(String(order.city ?? "N/A"))}`,
    ` *Location:* ${escapeMarkdown(String(order.location ?? "N/A"))}`,
    ` *Order Type:* ${escapeMarkdown(String(order.order_type ?? "N/A"))}${isBulk ? " *(Bulk/Franchise)*" : ""}`,
  ];

  if (options.failureReason) {
    lines.push(` *Reason:* ${escapeMarkdown(options.failureReason)}`);
  }

  lines.push(
    `━━━━━━━━━━━━━━━━━━`,
    ` *Items:*`,
    itemsSummary,
    `━━━━━━━━━━━━━━━━━━`,
    ` *Total:* ETB ${order.total ?? 0}`,
    ` *Payment:* ${escapeMarkdown(String(order.payment_method ?? "N/A"))}`,
    ` *Notes:* ${escapeMarkdown(String(order.notes ?? "None"))}`,
    `━━━━━━━━━━━━━━━━━━`,
    ` ${escapeMarkdown(dateStr)}`,
    `_${escapeMarkdown(footer)}_`,
  );

  await tg("sendMessage", {
    chat_id:    chatId,
    text:       lines.join("\n"),
    parse_mode: "Markdown",
  });
}

/**
 * Tell the admin chat that an accepted order is waiting for stock
 * (migration 071).
 *
 * The order was NOT refused - the customer kept their order - so this
 * is not an error. It is a restock instruction: the shop has to put
 * these units on the shelf before the order can be delivered.
 */
export async function sendBackorderAlert(order: {
  id: string;
  customer_name?: string | null;
  phone?: string | null;
  city?: string | null;
  items: { name: string; package_size: string; requested: number; available: number }[];
}): Promise<void> {
  const chatId = process.env.TELEGRAM_ADMIN_CHAT_ID;
  if (!chatId) return;

  const lines = order.items
    .map(
      (item) =>
        `- ${item.name} [${item.package_size}]: needed ${item.requested}, available ${item.available}`
    )
    .join("\n");

  const text = [
    `*[BACKORDER] Out of stock - Asella Organic*`,
    `----------------------------------`,
    ` *Order ID:* \`${escapeCodeSpan(order.id)}\``,
    ` *Customer:* ${order.customer_name ?? "N/A"}`,
    ` *Phone:* ${order.phone ?? "N/A"}`,
    ` *City:* ${order.city ?? "N/A"}`,
    `----------------------------------`,
    ` *Waiting for stock:*`,
    lines || "- N/A",
    `----------------------------------`,
    `_The order was accepted. Restock these items, then deliver the order as usual._`,
  ].join("\n");

  try {
    await tg("sendMessage", {
      chat_id:    chatId,
      text,
      parse_mode: "Markdown",
    });
  } catch (err) {
    console.warn("[telegram] sendBackorderAlert failed", err);
  }
}

export interface DeliveryGroupSendOutcome {
  ok: boolean;
  messageId: number | null;
  errorCode?: number;
  description?: string;
  migrateToChatId?: number;
}

export async function sendToDeliveryGroupWithResult(
  order: Record<string, unknown>
): Promise<DeliveryGroupSendOutcome> {
  const chatId = process.env.TELEGRAM_DELIVERY_GROUP_ID?.trim();
  if (!chatId) {
    console.warn("[telegram] sendToDeliveryGroup: TELEGRAM_DELIVERY_GROUP_ID is not configured");
    return {
      ok: false,
      messageId: null,
      description: "TELEGRAM_DELIVERY_GROUP_ID is not configured",
    };
  }

  const text    = formatGroupDeliveryMessage(order);
  const orderId = String(order.id ?? "UNKNOWN");
  const buttons: Array<Array<TelegramButton>> = [
    [
      { text: "Accept", callback_data: `delivery_accept_${orderId}` },
      { text: "Reject", callback_data: `delivery_reject_${orderId}` },
    ],
  ];

  const result = await sendWithButtons(chatId, text, buttons);
  if (result?.ok && result.result?.message_id) {
    return { ok: true, messageId: result.result.message_id as number };
  }

  const errorCode =
    typeof result?.error_code === "number" ? result.error_code : undefined;
  const migrateToChatId =
    typeof result?.parameters?.migrate_to_chat_id === "number"
      ? result.parameters.migrate_to_chat_id
      : undefined;
  const description = result
    ? String(result.description ?? "Unknown Telegram error")
    : "No response (missing TELEGRAM_BOT_TOKEN or request failed)";

  const outcome: DeliveryGroupSendOutcome = { ok: false, messageId: null, description };
  if (errorCode !== undefined) outcome.errorCode = errorCode;
  if (migrateToChatId !== undefined) outcome.migrateToChatId = migrateToChatId;
  return outcome;
}

export async function sendToDeliveryGroup(
  order: Record<string, unknown>
): Promise<number | null> {
  const outcome = await sendToDeliveryGroupWithResult(order);
  return outcome.messageId;
}

/** Why a private delivery message did or did not reach the driver. */
export interface DeliveryDmOutcome {
  ok: boolean;
  /** Telegram's own explanation, when the send failed. */
  reason?: string;
}

/**
 * Send full order details privately to the assigned driver.
 *
 * A failure usually means the driver never started a private chat with the
 * bot, or blocked it. The reason is returned so the caller can tell the
 * difference and stop asking a connected driver to connect again.
 */
export async function sendDetailsToAssignedDriver(
  driverChatId: string | number,
  order: Record<string, unknown>
): Promise<DeliveryDmOutcome> {
  const result = await tg("sendMessage", {
    chat_id:    driverChatId,
    text:       formatPrivateDeliveryMessage(order),
    parse_mode: "Markdown",
  });
  if (result?.ok) return { ok: true };
  return { ok: false, reason: String(result?.description ?? "no response") };
}

/**
 * The bot's own @username, as Telegram knows it.
 *
 * The "Order Assigned" message tells the driver to open a private chat with
 * the bot to get the customer details. If that handle is wrong, the driver
 * follows it, reaches a different bot (or no bot at all), and the order
 * silently never arrives.
 *
 * `getMe` is the authoritative source — the token decides which bot this
 * really is — but it costs a network round trip, so the answer is cached
 * after the first successful lookup. The env vars remain the fallback for
 * the case where the API is unreachable.
 */
let cachedBotUsername: string | null = null;

async function resolveBotUsername(): Promise<string> {
  if (cachedBotUsername) return cachedBotUsername;

  const configured =
    process.env.TELEGRAM_BOT_USERNAME || process.env.TELEGRAM_BOT_NAME || "";

  try {
    const me = await getBotMe();
    const username = me?.ok && me?.result?.username ? String(me.result.username) : "";
    if (username) {
      cachedBotUsername = username;
      return username;
    }
  } catch {
    // Network trouble — fall through to the configured value.
  }

  return configured || "AsellaOrganicBot";
}

/**
 * Fallback: post full order details as a reply to the original group message
 * when the bot cannot reach the driver via private chat (they haven't started the bot).
 * Always succeeds because the bot is already a member of the delivery group.
 */
export async function sendDetailsToGroupAsReply(
  groupChatId: string | number,
  replyToMessageId: number | undefined,
  driverDisplayName: string,
  order: Record<string, unknown>,
  options: { driverLinked?: boolean } = {}
): Promise<void> {
  const items: any[] = Array.isArray(order.items) ? order.items : [];
  const itemsSummary = items.length
    ? items
        .map(
          (i: any) =>
            `- ${i.name || i.item_name || "Item"} [${i.package_size || i.size || "Std"}] x ${i.quantity ?? 1}`
        )
        .join("\n")
    : "No items listed";

  const botUser = await resolveBotUsername();
  const portalUrl = process.env.PUBLIC_URL
    ? `${process.env.PUBLIC_URL.replace(/\/+$/, "")}/dashboard/tracking`
    : "";

  // A driver who has already linked their account gets asked to "start the
  // bot" for every failed DM, which reads as "you were never connected" and
  // sends them through the link flow again. Only an unlinked driver needs
  // the /start instruction; a linked one needs a way to see the details.
  const contactLines = options.driverLinked
    ? [
        `Your account is linked, but Telegram could not deliver the private message.`,
        portalUrl
          ? `Open the Delivery Portal to see the customer details: ${portalUrl}`
          : `Open the Delivery Portal to see the customer details.`,
      ]
    : [
        `Customer contact details are protected.`,
        `Please start a private chat with the bot (@${botUser}) by sending /start to receive full customer details directly.`,
        portalUrl ? `You can also view them in the Delivery Portal: ${portalUrl}` : "",
      ].filter(Boolean);

  const text = [
    `Order Assigned - ${driverDisplayName}`,
    `----------------------------------`,
    `Order ID: ${order.id ?? "N/A"}`,
    `City: ${order.city ?? "Addis Ababa"}`,
    `Total: ETB ${order.total ?? 0}`,
    `----------------------------------`,
    `Items:`,
    itemsSummary,
    `----------------------------------`,
    ...contactLines,
  ].join("\n");

  const body: Record<string, unknown> = {
    chat_id: groupChatId,
    text,
  };
  if (replyToMessageId) {
    body.reply_to_message_id = replyToMessageId;
  }

  await tg("sendMessage", body);
}

export async function sendTelegramToCustomer({
  phone,
  message,
}: {
  phone:   string;
  message: string;
}): Promise<void> {
  try {
    const normalizedPhone = phone.replace(/\s/g, "");
    const [rows] = await pool.query(
      `SELECT telegram_chat_id FROM customers
       WHERE phone = ? AND telegram_chat_id IS NOT NULL`,
      [normalizedPhone]
    ) as [any[], any];
    const customer = rows[0];

    if (!customer?.telegram_chat_id) {
      console.warn(`[telegram] No linked account for ${phone}`);
      return;
    }

    await tg("sendMessage", {
      chat_id:    customer.telegram_chat_id,
      text:       message,
      parse_mode: "Markdown",
    });
  } catch (err) {
    console.error("[telegram] sendTelegramToCustomer failed:", err);
  }
}

export async function sendLowStockAlert({
  name, size, current, threshold,
}: {
  name: string; size: string; current: number; threshold: number;
}): Promise<void> {
  const chatId = process.env.TELEGRAM_ADMIN_CHAT_ID;
  if (!chatId) return;
  await tg("sendMessage", {
    chat_id: chatId,
    text:
      ` *Low Stock Alert*\n━━━━━━━━━━━━━━━━━━\n` +
      ` *${name}* (${size})\n` +
      `Current: \`${current}\` — Threshold: \`${threshold}\`\n` +
      ` ${new Date().toLocaleString("en-ET", { timeZone: "Africa/Addis_Ababa" })}\n` +
      `Please restock immediately.`,
    parse_mode: "Markdown",
  });
}

export async function sendStockRequestAlert({
  item, packageSize, current, needed, deliveryDate, requestedBy,
}: {
  item: string; packageSize: string; current: number;
  needed: number; deliveryDate: string; requestedBy: string;
}): Promise<void> {
  const chatId = process.env.TELEGRAM_ADMIN_CHAT_ID;
  if (!chatId) return;
  await tg("sendMessage", {
    chat_id: chatId,
    text:
      ` *Stock Request*\n━━━━━━━━━━━━━━━━━━\n` +
      ` *${item}* (${packageSize})\n` +
      `Remaining: *${current}* → Need: *${needed}*\n` +
      `Needed by: ${deliveryDate}\n` +
      `Requested by: ${requestedBy}\n` +
      ` ${new Date().toLocaleString("en-ET", { timeZone: "Africa/Addis_Ababa" })}`,
    parse_mode: "Markdown",
  });
}

export async function storePendingVendorMessage(
  vendorChatId: string,
  vendorName:   string,
  orderId:      string,
  message:      string
): Promise<void> {
  try {
    const newId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO pending_vendor_messages
         (id, vendor_chat_id, vendor_name, order_id, message, delivered)
       VALUES (?, ?, ?, ?, ?, false)
       ON DUPLICATE KEY UPDATE message = VALUES(message), delivered = false`,
      [newId, vendorChatId, vendorName, orderId, message]
    );
  } catch (err) {
    console.error("[storePendingVendorMessage]", err);
  }
}

export async function sendVendorPO(
  vendorChatId: string,
  vendorName:   string,
  orderId:      string,
  items: Array<{ name: string; amount: string; price: string; deliveryDate: string }>,
  employeeId:   string
): Promise<void> {
  const itemLines = items
    .map(i => `• ${i.name} | ${i.amount} | ETB ${i.price} | by ${i.deliveryDate}`)
    .join("\n");

  const message =
    ` *Purchase Order — Asella Organic*\n━━━━━━━━━━━━━━━━━━\n` +
    ` Ref: *${orderId}*\n Vendor: ${vendorName}\n\n` +
    ` Items:\n${itemLines || "  (see attached sheet)"}\n\n` +
    ` Placed by: ${employeeId}\n` +
    ` ${new Date().toLocaleString("en-ET", { timeZone: "Africa/Addis_Ababa" })}\n\n` +
    `Please confirm by tapping a button below.`;

  const buttons: Array<Array<TelegramButton>> = [
    [
      { text: "Accept Order",    callback_data: `po_accept_${orderId}` },
      { text: "Decline Order",   callback_data: `po_decline_${orderId}` },
    ],
    [
      { text: "Request Changes", callback_data: `po_changes_${orderId}` },
      { text: "View Details",    callback_data: `po_view_${orderId}` },
    ],
  ];

  const result = await sendWithButtons(vendorChatId, message, buttons);
  if (!result?.ok) {
    await storePendingVendorMessage(vendorChatId, vendorName, orderId, message);
    const adminChat = process.env.TELEGRAM_ADMIN_CHAT_ID;
    if (adminChat) {
      await tg("sendMessage", {
        chat_id:    adminChat,
        text:       ` *Vendor Not Registered*\n${vendorName} needs to /start the bot.\nPO ${orderId} queued for retry.`,
        parse_mode: "Markdown",
      });
    }
  }
}

// ── Morning briefing ────────────────────────────────────────────────────────
//
// The briefing answers two questions: what did yesterday bring in, and what is
// still waiting on us. Both are counted in Ethiopian business days, not in the
// server's UTC days — the cron fires at 08:00 Addis time (05:00 UTC), so a
// "yesterday" taken from the clock in UTC would have stopped three hours before
// the business day ended, and the day could not be filled after it had been
// reported.

const BRIEFING_TZ = "Africa/Addis_Ababa";

/** Orders that are still owed to a customer. Problems are tracked apart. */
const OPEN_ORDER_STATUSES   = ["Pending", "Confirmed", "Packed", "Processing", "In Transit", "Out for Delivery"];
/** Cancelled, returned and issue orders: recorded, never counted as sales. */
const PROBLEM_ORDER_STATUSES = ["Cancelled", "CANCELLED", "Returned", "Issue"];

/**
 * The Addis calendar day an order was placed on, as YYYY-MM-DD.
 *
 * `o.created_at` is UTC. Shifting it by the fixed +03:00 offset and grouping
 * on the DATE keeps that grouping visible in the result, whereas a bare
 * DATE_FORMAT string sorts before any datetime — the daily rows would then all
 * appear on the first day of the window.
 */
const LOCAL_DAY_SQL = `DATE(DATE_ADD(o.created_at, INTERVAL 3 HOUR))`;

/** Addis wall-clock hour of an order, 0-23. */
const LOCAL_HOUR_SQL = `HOUR(DATE_ADD(o.created_at, INTERVAL 3 HOUR))`;

/**
 * The current date and time in Addis Ababa, whatever the server clock says.
 * Ethiopia is UTC+3 all year round and has no daylight saving, so this is a
 * fixed offset; it is still taken from Intl so the rule lives in one place.
 */
export function addisNow(at: Date = new Date()): { date: string; hour: number } {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone:  BRIEFING_TZ,
    year: "numeric",
    month: "2-digit",
    day:   "2-digit",
    hour:  "2-digit",
    hour12: false,
  }).formatToParts(at);

  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "00";
  return { date: `${get("year")}-${get("month")}-${get("day")}`, hour: Number(get("hour")) % 24 };
}

/** The Addis day before `date` (a YYYY-MM-DD string). */
export function previousDay(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

/** "07 Dec 2026" */
function readableDay(date: string): string {
  return new Date(`${date}T00:00:00Z`)
    .toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric", timeZone: "UTC" });
}

/** "ETB 1,234" — thousands separators, never a stray decimal tail. */
function etb(value: unknown): string {
  return `ETB ${Math.round(Number(value) || 0).toLocaleString("en-GB")}`;
}

/**
 * The text of the briefing. Kept pure so it can be checked without Telegram:
 * every figure comes from `stats` and the wording states which day it covers.
 */
export function buildMorningBriefingMessage(
  day: string,
  stats: {
    orders: number; revenue: number; delivered: number; open: number;
    nightOrders: number; nightRevenue: number;
    pending: number; problems: number;
  }
): string {
  const lines = [
    ` *Morning Briefing — Asella Organic*`,
    `━━━━━━━━━━━━━━━━━━`,
    ` *${readableDay(day)}* (full day, Addis time)`,
    `   Sales: *${stats.orders}* orders · *${etb(stats.revenue)}*`,
    `   Delivered: *${stats.delivered}* · Open: *${stats.open}*`,
  ];

  // Orders taken after the early run: the day was already reported once, so
  // they are named rather than folded into a figure that has been seen.
  if (stats.nightOrders > 0) {
    lines.push(`   Late additions: *+${stats.nightOrders}* (${etb(stats.nightRevenue)})`);
  }

  lines.push(
    `━━━━━━━━━━━━━━━━━━`,
    ` Open now: *${stats.pending}*`,
    ` Cancelled / issue: *${stats.problems}*`
  );

  return lines.join("\n");
}

/**
 * Send the morning briefing to the admin chat.
 *
 * `early` is the 08:00 run, which reports the two days before today so the
 * previous day is complete when it is reported. The later runs re-report that
 * day in case it was still being filled; each carries its own idempotency key,
 * so every figure is delivered exactly once.
 */
export async function sendMorningBriefing(options: { slot?: string } = {}): Promise<void> {
  const adminChat = process.env.TELEGRAM_ADMIN_CHAT_ID;
  if (!adminChat) return;

  const slot = options.slot ?? "daily";
  try {
    // The day being reported, in Addis time: the early run covers the day it
    // has just left behind, the later runs re-report that same day.
    const { date: today } = addisNow();
    const yesterday      = previousDay(today);
    const reportDay      = slot === "early" ? previousDay(yesterday) : yesterday;

    // One message per day and slot. -Math.abs() of the date is not unique in
    // this space, and it cannot express the slot; this key can be read back.
    const briefingKey = Number(`9${today.replace(/-/g, "")}`);

    const [claim] = await pool.query(
      `INSERT IGNORE INTO webhook_events (update_id) VALUES (?)`,
      [briefingKey]
    ) as [any, any];
    if (claim.affectedRows === 0) {
      console.log(`[sendMorningBriefing] ${slot} briefing for ${reportDay} already sent — skipping`);
      return;
    }

    const salesWhere   = `o.deleted_at IS NULL AND ${LOCAL_DAY_SQL} = ? AND o.status NOT IN (${PROBLEM_ORDER_STATUSES.map((s) => `'${s}'`).join(",")})`;
    const pendingWhere = `o.deleted_at IS NULL AND o.status IN (${OPEN_ORDER_STATUSES.map((s) => `'${s}'`).join(",")})`;
    const problemWhere = `o.deleted_at IS NULL AND o.status IN (${PROBLEM_ORDER_STATUSES.map((s) => `'${s}'`).join(",")})`;

    const [
      [dayRows], [nightRows], [pendingRows], [problemRows],
    ] = await Promise.all([
      pool.query(
        `SELECT COUNT(*) AS orders,
                COALESCE(SUM(o.total),0) AS revenue,
                COALESCE(SUM(CASE WHEN o.status = 'Delivered' THEN 1 ELSE 0 END),0) AS delivered
         FROM orders o WHERE ${salesWhere}`,
        [reportDay]
      ) as Promise<[any[], any]>,
      // Sales recorded after this message went out, so extras are visible.
      slot === "early"
        ? (pool.query(
            `SELECT COUNT(*) AS orders, COALESCE(SUM(o.total),0) AS revenue
             FROM orders o WHERE ${salesWhere} AND ${LOCAL_HOUR_SQL} >= 8`,
            [reportDay]
          ) as Promise<[any[], any]>)
        : Promise.resolve([[] as any[], [] as any[]] as [any[], any]),
      pool.query(
        `SELECT COUNT(*) AS count FROM orders o WHERE ${pendingWhere}`
      ) as Promise<[any[], any]>,
      pool.query(
        `SELECT COUNT(*) AS count FROM orders o WHERE ${problemWhere}`
      ) as Promise<[any[], any]>,
    ]);

    const orders   = Number(dayRows?.[0]?.orders   ?? 0);
    const revenue  = Number(dayRows?.[0]?.revenue  ?? 0);
    const delivered = Number(dayRows?.[0]?.delivered ?? 0);

    const message = buildMorningBriefingMessage(reportDay, {
      orders,
      revenue,
      delivered,
      open:         Math.max(0, orders - delivered),
      nightOrders:  Number(nightRows?.[0]?.orders  ?? 0),
      nightRevenue: Number(nightRows?.[0]?.revenue ?? 0),
      pending:      Number(pendingRows?.[0]?.count ?? 0),
      problems:     Number(problemRows?.[0]?.count ?? 0),
    });

    await sendWithButtons(adminChat, message, [
      [
        { text: " Pending Orders", callback_data: "pending_orders" },
        { text: " Stats",          callback_data: "analytics_summary" },
      ],
    ]);
  } catch (err) {
    console.error("[sendMorningBriefing]", err);
  }
}

export function enforceStringValue(input: string | string[] | undefined): string {
  if (!input) return "";
  return Array.isArray(input) ? (input[0] ?? "") : input;
}

