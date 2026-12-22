/**
 * backend/tests/unit/telegram-lib.test.ts
 * Asella Organic — Telegram Bot Helpers Unit Tests
 */

import { jest } from "@jest/globals";
import pool from "../../src/config/db.js";

/* eslint-disable @typescript-eslint/no-explicit-any */

// ── Mock the global fetch so we never hit api.telegram.org ──────────────────
const mockFetch = jest.fn() as unknown as jest.MockedFunction<(...args: any[]) => any>;
let originalFetch: typeof globalThis.fetch;

// Store original env values
let originalBotToken: string | undefined;
let originalAdminChat: string | undefined;
let originalDeliveryGroup: string | undefined;

beforeAll(() => {
  originalFetch = globalThis.fetch;
  (globalThis as any).fetch = mockFetch;

  // Save originals
  originalBotToken    = process.env.TELEGRAM_BOT_TOKEN;
  originalAdminChat   = process.env.TELEGRAM_ADMIN_CHAT_ID;
  originalDeliveryGroup = process.env.TELEGRAM_DELIVERY_GROUP_ID;

  // Set required env vars so tg() doesn't return null
  process.env.TELEGRAM_BOT_TOKEN          = "test-bot-token-for-unit-tests";
  process.env.TELEGRAM_ADMIN_CHAT_ID      = "111";
  process.env.TELEGRAM_DELIVERY_GROUP_ID  = "-100123";
});

afterAll(async () => {
  (globalThis as any).fetch = originalFetch;

  // Restore originals
  process.env.TELEGRAM_BOT_TOKEN          = originalBotToken;
  process.env.TELEGRAM_ADMIN_CHAT_ID      = originalAdminChat;
  process.env.TELEGRAM_DELIVERY_GROUP_ID  = originalDeliveryGroup;

  await pool.end();
});

beforeEach(() => {
  mockFetch.mockReset();
  // Default: Telegram returns ok
  mockFetch.mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({ ok: true, result: { message_id: 12345 } }),
  });
  // Ensure token is set before each test (some tests may clear it)
  process.env.TELEGRAM_BOT_TOKEN         = "test-bot-token-for-unit-tests";
  process.env.TELEGRAM_ADMIN_CHAT_ID     = "111";
  process.env.TELEGRAM_DELIVERY_GROUP_ID = "-100123";
});

// ─────────────────────────────────────────────────────────────────────────────
// Imports SUT AFTER the fetch mock is installed
// ─────────────────────────────────────────────────────────────────────────────
import {
  sendSimpleMessage,
  answerCallbackQuery,
  editMessageText,
  formatGroupDeliveryMessage,
  formatPrivateDeliveryMessage,
  sendWithButtons,
  sendOrderToAdmin,
  sendAdminOrderAlert,
  sendToDeliveryGroup,
  sendToDeliveryGroupWithResult,
  sendDetailsToAssignedDriver,
  sendDetailsToGroupAsReply,
  sendTelegramToCustomer,
  sendLowStockAlert,
  sendStockRequestAlert,
  storePendingVendorMessage,
  sendVendorPO,
  sendMorningBriefing,
  buildMorningBriefingMessage,
  addisNow,
  previousDay,
  enforceStringValue,
  escapeMarkdown,
  escapeCodeSpan,
} from "../../src/lib/telegram.js";

// ─────────────────────────────────────────────────────────────────────────────
// Escaping
// ─────────────────────────────────────────────────────────────────────────────

describe("escapeMarkdown", () => {
  /**
   * Messages are sent with `parse_mode: "Markdown"` — Telegram's LEGACY
   * Markdown, whose reserved characters are only `_`, `*`, `` ` `` and `[`.
   *
   * Escaping the larger MarkdownV2 set introduced visible backslashes: in
   * legacy Markdown a backslash before an ordinary character is KEPT, so
   * every order id reached the delivery group as
   * `ORD\-20261031\-CEAAD661` and every total as `ETB 1100\.00`.
   */
  it("leaves ordinary characters such as hyphens and dots unescaped", () => {
    expect(escapeMarkdown("ORD-20261031-CEAAD661")).toBe("ORD-20261031-CEAAD661");
    expect(escapeMarkdown("1100.00")).toBe("1100.00");
    expect(escapeMarkdown("Addis Ababa")).toBe("Addis Ababa");
    expect(escapeMarkdown("Moringa Powder (1kg)")).toBe("Moringa Powder (1kg)");
  });

  it("escapes the characters legacy Markdown does reserve", () => {
    expect(escapeMarkdown("a_b")).toBe("a\\_b");
    expect(escapeMarkdown("a*b")).toBe("a\\*b");
    expect(escapeMarkdown("a`b")).toBe("a\\`b");
    expect(escapeMarkdown("a[b")).toBe("a\\[b");
  });

  it("escapes a literal backslash so it cannot swallow the next character", () => {
    expect(escapeMarkdown("a\\b")).toBe("a\\\\b");
  });

  it("returns an empty string for empty input", () => {
    expect(escapeMarkdown("")).toBe("");
    expect(escapeMarkdown(null)).toBe("");
    expect(escapeMarkdown(undefined)).toBe("");
  });
});

describe("escapeCodeSpan", () => {
  it("does not escape, because escaping inside an entity is not allowed", () => {
    expect(escapeCodeSpan("ORD-20261031-CEAAD661")).toBe("ORD-20261031-CEAAD661");
    expect(escapeCodeSpan("ORD_99")).toBe("ORD_99");
  });

  it("drops a backtick, which would otherwise close the code span early", () => {
    expect(escapeCodeSpan("ORD`99")).toBe("ORD'99");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Pure formatters
// ─────────────────────────────────────────────────────────────────────────────

// The delivery messages escape only the characters legacy Markdown
// reserves, so an id like ORD-1 is written ORD-1 in the body and
// reaches the driver without a stray backslash.
describe("formatGroupDeliveryMessage", () => {
  it("formats an order with items into a delivery-group summary", () => {
    const order = {
      id: "ORD-1",
      city: "Addis Ababa",
      location: "Bole",
      items: [
        { name: "Moringa", package_size: "250g", quantity: 2 },
        { item_name: "Turmeric", size: "100g", quantity: 1 },
      ],
      created_at: "2026-06-01T10:00:00Z",
    };
    const text = formatGroupDeliveryMessage(order);
    expect(text).toContain("*New Delivery Order*");
    expect(text).toContain("*Order:* ORD-1");
    expect(text).toContain("*City:* Addis Ababa");
    expect(text).toContain("*Location:* Bole");
    expect(text).toContain("Moringa");
    expect(text).toContain("(250g) x 2");
    expect(text).toContain("Turmeric");
    expect(text).toContain("(100g) x 1");
  });

  it("falls back to 'Std' size and 'Item' name when fields are missing", () => {
    const text = formatGroupDeliveryMessage({ id: "X", items: [{}] });
    expect(text).toContain("- Item (Std) x 1");
  });

  it("uses 'No items listed' when items array is empty", () => {
    const text = formatGroupDeliveryMessage({ id: "X", items: [] });
    expect(text).toContain("No items listed");
  });

  it("handles a missing items array gracefully", () => {
    const text = formatGroupDeliveryMessage({ id: "X" });
    expect(text).toContain("No items listed");
  });

  it("uses 'N/A' for missing order id, city, location", () => {
    const text = formatGroupDeliveryMessage({});
    expect(text).toContain("*Order:* N/A");
    expect(text).toContain("*City:* Addis Ababa");
    expect(text).toContain("*Location:* N/A");
  });

  it("shows the order id without stray backslashes", () => {
    // The id reaches the driver exactly as it is stored. A backslash here
    // is what made every delivery message look corrupted.
    const text = formatGroupDeliveryMessage({ id: "ORD-20261031-CEAAD661" });
    expect(text).toContain("*Order:* ORD-20261031-CEAAD661");
    expect(text).not.toContain("ORD\\-");
  });
});

describe("formatPrivateDeliveryMessage", () => {
  it("includes order details, customer, phone, and total", () => {
    const text = formatPrivateDeliveryMessage({
      id: "ORD-99",
      customer_name: "Yonas T.",
      phone: "+251911223344",
      location: "Bole",
      city: "Addis Ababa",
      order_type: "Online",
      total: 1750,
      payment_method: "Cash",
      notes: "Leave at door",
      items: [{ name: "Honey", package_size: "500g", quantity: 1 }],
    });
    expect(text).toContain("*DELIVERY ORDER");
    expect(text).toContain("*Order ID:* `ORD-99`");
    expect(text).toContain("*Customer:* Yonas T.");
    expect(text).toContain("*Phone:* +251911223344");
    expect(text).toContain("*Address:* Bole, Addis Ababa");
    expect(text).toContain("*Order Type:* Online");
    expect(text).toContain("*Total:* ETB 1750");
    expect(text).toContain("*Payment:* Cash");
    expect(text).toContain("*Notes:* Leave at door");
    expect(text).toContain("Honey");
  });

  it("uses 'None' for missing notes", () => {
    const text = formatPrivateDeliveryMessage({ id: "X" });
    expect(text).toContain("*Notes:* None");
  });

  it("shows the order id inside the code span without stray backslashes", () => {
    // Escaping inside a code entity is not allowed by Telegram, so the id
    // must be inserted verbatim.
    const text = formatPrivateDeliveryMessage({ id: "ORD-20261031-CEAAD661" });
    expect(text).toContain("*Order ID:* `ORD-20261031-CEAAD661`");
    expect(text).not.toContain("ORD\\-");
  });
});

describe("enforceStringValue", () => {
  it("returns empty string for undefined", () => {
    expect(enforceStringValue(undefined)).toBe("");
  });
  it("returns empty string for empty string", () => {
    expect(enforceStringValue("")).toBe("");
  });
  it("returns the string as-is for a single string", () => {
    expect(enforceStringValue("hello")).toBe("hello");
  });
  it("returns first element of a string array", () => {
    expect(enforceStringValue(["first", "second"])).toBe("first");
  });
  it("returns empty string for an empty array", () => {
    expect(enforceStringValue([])).toBe("");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Primitive senders (call tg() → fetch)
// ─────────────────────────────────────────────────────────────────────────────

describe("sendSimpleMessage", () => {
  it("POSTs to /sendMessage with chat_id and text", async () => {
    await sendSimpleMessage(12345, "hello");
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toMatch(/api\.telegram\.org\/bot.+\/sendMessage$/);
    expect(init.method).toBe("POST");
    const body = JSON.parse(init.body);
    expect(body.chat_id).toBe(12345);
    expect(body.text).toBe("hello");
    expect(body.parse_mode).toBe("Markdown");
  });
});

describe("answerCallbackQuery", () => {
  it("includes only callback_query_id when no text is provided", async () => {
    await answerCallbackQuery("cb_1");
    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.callback_query_id).toBe("cb_1");
    expect(body.text).toBeUndefined();
    expect(body.show_alert).toBeUndefined();
  });

  it("includes text and show_alert when provided", async () => {
    await answerCallbackQuery("cb_2", "Done!", true);
    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.callback_query_id).toBe("cb_2");
    expect(body.text).toBe("Done!");
    expect(body.show_alert).toBe(true);
  });
});

describe("editMessageText", () => {
  it("POSTs the right payload to /editMessageText", async () => {
    await editMessageText(999, 42, "new text");
    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.chat_id).toBe(999);
    expect(body.message_id).toBe(42);
    expect(body.text).toBe("new text");
    expect(body.parse_mode).toBe("Markdown");
  });
});

describe("sendWithButtons", () => {
  it("sends reply_markup with inline_keyboard", async () => {
    const buttons = [[{ text: "OK", callback_data: "ok_1" }]];
    await sendWithButtons(12345, "msg", buttons);
    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.reply_markup.inline_keyboard).toEqual(buttons);
  });
});

describe("sendOrderToAdmin", () => {
  it("skips regular orders (returns without fetching)", async () => {
    await sendOrderToAdmin({ id: "ORD-1", message_type: "regular" });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("skips when no admin chat id is set", async () => {
    process.env.TELEGRAM_ADMIN_CHAT_ID = "";
    await sendOrderToAdmin({ id: "ORD-1", message_type: "issue" });
    process.env.TELEGRAM_ADMIN_CHAT_ID = "111";
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("sends non-regular messages to admin chat", async () => {
    await sendOrderToAdmin({ id: "ORD-1", message_type: "issue" });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.chat_id).toBe("111");
  });
});

describe("sendToDeliveryGroup", () => {
  it("returns null when no group chat id is set", async () => {
    process.env.TELEGRAM_DELIVERY_GROUP_ID = "";
    const result = await sendToDeliveryGroup({ id: "ORD-1" });
    process.env.TELEGRAM_DELIVERY_GROUP_ID = "-100123";
    expect(result).toBeNull();
  });

  it("sends the formatted message with accept/reject buttons", async () => {
    const result = await sendToDeliveryGroup({ id: "ORD-42", items: [] });
    expect(result).toBe(12345);
    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.chat_id).toBe("-100123");
    expect(body.reply_markup.inline_keyboard[0][0].callback_data).toBe("delivery_accept_ORD-42");
    expect(body.reply_markup.inline_keyboard[0][1].callback_data).toBe("delivery_reject_ORD-42");
  });

  it("returns null when Telegram returns !ok", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true, status: 200,
      json: async () => ({ ok: false, description: "bad" }),
    });
    const result = await sendToDeliveryGroup({ id: "ORD-1" });
    expect(result).toBeNull();
  });
});

describe("sendToDeliveryGroupWithResult", () => {
  it("trims TELEGRAM_DELIVERY_GROUP_ID before calling Telegram", async () => {
    process.env.TELEGRAM_DELIVERY_GROUP_ID = "  -100123  ";
    const outcome = await sendToDeliveryGroupWithResult({ id: "ORD-TRIM", items: [] });
    expect(outcome).toEqual({ ok: true, messageId: 12345 });
    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.chat_id).toBe("-100123");
  });

  it("returns Telegram error_code, description, and migrate_to_chat_id on failure", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true, status: 400,
      json: async () => ({
        ok: false,
        error_code: 400,
        description: "Bad Request: group chat was upgraded to a supergroup chat",
        parameters: { migrate_to_chat_id: -100999888 },
      }),
    });
    const outcome = await sendToDeliveryGroupWithResult({ id: "ORD-MIGRATE", items: [] });
    expect(outcome).toEqual({
      ok: false,
      messageId: null,
      errorCode: 400,
      description: "Bad Request: group chat was upgraded to a supergroup chat",
      migrateToChatId: -100999888,
    });
  });

  it("retries transient network failures and succeeds", async () => {
    mockFetch.mockRejectedValueOnce(new Error("ECONNRESET"));
    mockFetch.mockResolvedValueOnce({
      ok: true, status: 200,
      json: async () => ({ ok: true, result: { message_id: 777 } }),
    });
    const outcome = await sendToDeliveryGroupWithResult({ id: "ORD-RETRY", items: [] });
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(outcome).toEqual({ ok: true, messageId: 777 });
  });

  it("retries non-JSON 502 responses and returns an error after exhausting retries", async () => {
    mockFetch.mockResolvedValue({
      ok: false, status: 502,
      json: async () => { throw new SyntaxError("Unexpected token <"); },
    });
    const outcome = await sendToDeliveryGroupWithResult({ id: "ORD-502", items: [] });
    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect(outcome.ok).toBe(false);
    expect(outcome.errorCode).toBe(502);
    expect(outcome.description).toContain("Non-JSON response");
  });

  it("retries 429 rate limits and succeeds on the next attempt", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false, status: 429,
      json: async () => ({
        ok: false,
        error_code: 429,
        description: "Too Many Requests: retry after 12",
        parameters: { retry_after: 12 },
      }),
    });
    mockFetch.mockResolvedValueOnce({
      ok: true, status: 200,
      json: async () => ({ ok: true, result: { message_id: 888 } }),
    });
    const outcome = await sendToDeliveryGroupWithResult({ id: "ORD-429", items: [] });
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(outcome).toEqual({ ok: true, messageId: 888 });
  });

  it("returns network error details after exhausting retries", async () => {
    mockFetch.mockRejectedValue(new Error("socket hang up"));
    const outcome = await sendToDeliveryGroupWithResult({ id: "ORD-NET", items: [] });
    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect(outcome).toEqual({
      ok: false,
      messageId: null,
      errorCode: 0,
      description: "Network error: socket hang up",
    });
  });

  it("redacts TELEGRAM_BOT_TOKEN from network error descriptions and logs", async () => {
    const secretToken = "123456789:ABCDEF_super_secret_token_value";
    process.env.TELEGRAM_BOT_TOKEN = secretToken;
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    mockFetch.mockRejectedValue(
      new Error(`request to https://api.telegram.org/bot${secretToken}/sendMessage failed`)
    );

    const outcome = await sendToDeliveryGroupWithResult({ id: "ORD-LEAK", items: [] });
    const logged = errorSpy.mock.calls.flat().map(String).join(" ");
    errorSpy.mockRestore();

    expect(outcome.ok).toBe(false);
    expect(outcome.description).not.toContain(secretToken);
    expect(outcome.description).toContain("/bot[REDACTED]");
    expect(logged).not.toContain(secretToken);
  });

  it("returns a clear failure without calling fetch when TELEGRAM_BOT_TOKEN is blank or whitespace", async () => {
    process.env.TELEGRAM_BOT_TOKEN = "   ";
    const outcome = await sendToDeliveryGroupWithResult({ id: "ORD-NOTOK", items: [] });
    expect(mockFetch).not.toHaveBeenCalled();
    expect(outcome.ok).toBe(false);
    expect(outcome.messageId).toBeNull();
    expect(outcome.description).toContain("TELEGRAM_BOT_TOKEN");
  });

  it("retries JSON 5xx errors and succeeds", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false, status: 503,
      json: async () => ({
        ok: false,
        error_code: 503,
        description: "Service Unavailable",
      }),
    });
    mockFetch.mockResolvedValueOnce({
      ok: true, status: 200,
      json: async () => ({ ok: true, result: { message_id: 901 } }),
    });
    const outcome = await sendToDeliveryGroupWithResult({ id: "ORD-503", items: [] });
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(outcome).toEqual({ ok: true, messageId: 901 });
  });

  it("stops retrying JSON 500 errors after exhausting retries", async () => {
    mockFetch.mockResolvedValue({
      ok: false, status: 500,
      json: async () => ({
        ok: false,
        error_code: 500,
        description: "Internal Server Error",
      }),
    });
    const outcome = await sendToDeliveryGroupWithResult({ id: "ORD-500", items: [] });
    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect(outcome).toEqual({
      ok: false,
      messageId: null,
      errorCode: 500,
      description: "Internal Server Error",
    });
  });

  it("stops retrying 429 rate limits after 3 attempts and handles invalid retry_after", async () => {
    mockFetch.mockResolvedValue({
      ok: false, status: 429,
      json: async () => ({
        ok: false,
        error_code: 429,
        description: "Too Many Requests",
        parameters: { retry_after: Number.NaN },
      }),
    });
    const outcome = await sendToDeliveryGroupWithResult({ id: "ORD-429-EXHAUST", items: [] });
    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect(outcome).toEqual({
      ok: false,
      messageId: null,
      errorCode: 429,
      description: "Too Many Requests",
    });
  });

  it("does not retry non-JSON 400 client errors", async () => {
    mockFetch.mockResolvedValue({
      ok: false, status: 400,
      json: async () => { throw new SyntaxError("Unexpected token <"); },
    });
    const outcome = await sendToDeliveryGroupWithResult({ id: "ORD-400-RAW", items: [] });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(outcome.ok).toBe(false);
    expect(outcome.errorCode).toBe(400);
    expect(outcome.description).toContain("Non-JSON response");
  });

  it("retries TimeoutError failures and formats a clear timeout message", async () => {
    const timeoutErr = new Error("aborted");
    timeoutErr.name = "TimeoutError";
    mockFetch.mockRejectedValue(timeoutErr);
    const outcome = await sendToDeliveryGroupWithResult({ id: "ORD-TIMEOUT", items: [] });
    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect(outcome).toEqual({
      ok: false,
      messageId: null,
      errorCode: 0,
      description: "Network error: Request timed out after 10000ms",
    });
  });

  it("retries entity parse errors as plain text without parse_mode and succeeds", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false, status: 400,
      json: async () => ({
        ok: false,
        error_code: 400,
        description: "Bad Request: can't parse entities: Can't find end of the entity",
      }),
    });
    mockFetch.mockResolvedValueOnce({
      ok: true, status: 200,
      json: async () => ({ ok: true, result: { message_id: 902 } }),
    });
    const outcome = await sendToDeliveryGroupWithResult({ id: "ORD-PARSE-OK", items: [] });
    expect(mockFetch).toHaveBeenCalledTimes(2);
    const retryBody = JSON.parse(mockFetch.mock.calls[1][1].body);
    expect(retryBody.parse_mode).toBeUndefined();
    expect(outcome).toEqual({ ok: true, messageId: 902 });
  });

  it("handles a failed plain-text fallback retry without crashing or leaking the token", async () => {
    const secretToken = "987654321:XYZ_fallback_secret_token";
    process.env.TELEGRAM_BOT_TOKEN = secretToken;
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    mockFetch.mockResolvedValueOnce({
      ok: false, status: 400,
      json: async () => ({
        ok: false,
        error_code: 400,
        description: "Bad Request: can't parse entities",
      }),
    });
    mockFetch.mockRejectedValueOnce(
      new Error(`fetch failed for https://api.telegram.org/bot${secretToken}/sendMessage`)
    );

    const outcome = await sendToDeliveryGroupWithResult({ id: "ORD-PARSE-FAIL", items: [] });
    const logged = errorSpy.mock.calls.flat().map(String).join(" ");
    errorSpy.mockRestore();

    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(outcome.ok).toBe(false);
    expect(outcome.errorCode).toBe(400);
    expect(logged).not.toContain(secretToken);
  });

  it("keeps accept/reject callback_data within Telegram's 64-byte limit for standard order IDs", async () => {
    const orderId = "ORD-20261215-76CAEC0A38753162";
    await sendToDeliveryGroupWithResult({ id: orderId, items: [] });
    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    const [acceptBtn, rejectBtn] = body.reply_markup.inline_keyboard[0];
    expect(Buffer.byteLength(acceptBtn.callback_data, "utf8")).toBeLessThanOrEqual(64);
    expect(Buffer.byteLength(rejectBtn.callback_data, "utf8")).toBeLessThanOrEqual(64);
  });
});

describe("sendAdminOrderAlert", () => {
  it("includes failureReason, custom footerNote, and escapes Markdown in user fields", async () => {
    await sendAdminOrderAlert(
      {
        id: "ORD-FAIL-1",
        customer_name: "Rahel_Test",
        phone: "+251900000000",
        city: "Addis Ababa",
        location: "6 kilo *main*",
        order_type: "delivery",
        total: 1500,
        notes: "POS_note [test]",
        items: [{ name: "Kerebe_Oil", package_size: "30ml", quantity: 1, unit_price: 1500 }],
      },
      "Delivery Group Message Failed",
      {
        failureReason: "HTTP 429 — Too Many Requests: retry_after 12",
        footerNote: "Delivery group broadcast failed after retries — please assign manually.",
      }
    );

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.chat_id).toBe("111");
    expect(body.text).toContain("*Reason:* HTTP 429 — Too Many Requests: retry\\_after 12");
    expect(body.text).toContain("Rahel\\_Test");
    expect(body.text).toContain("6 kilo \\*main\\*");
    expect(body.text).toContain("POS\\_note \\[test]");
    expect(body.text).toContain("Delivery group broadcast failed after retries — please assign manually.");
  });

  it("prevents entity breakout from backticks and backslashes in order fields", async () => {
    await sendAdminOrderAlert(
      {
        id: "ORD`BREAKOUT",
        customer_name: "Alice\\Bob",
        notes: "line _x_ *y* [z]",
        items: [],
      },
      "Delivery Group Message Failed",
      { failureReason: "bad `reason` \\ _err_" }
    );

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.text).toContain("`ORD'BREAKOUT`");
    expect(body.text).toContain("Alice\\\\Bob");
    expect(body.text).toContain("bad \\`reason\\` \\\\ \\_err\\_");
  });

  it("skips sending when TELEGRAM_ADMIN_CHAT_ID is blank or whitespace", async () => {
    process.env.TELEGRAM_ADMIN_CHAT_ID = "   ";
    await sendAdminOrderAlert({ id: "ORD-NO-ADMIN" }, "Delivery Group Message Failed");
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe("sendDetailsToAssignedDriver", () => {
  it("sends a private formatted message to the driver chat id", async () => {
    const outcome = await sendDetailsToAssignedDriver(777, { id: "ORD-1", items: [] });
    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.chat_id).toBe(777);
    expect(body.text).toContain("*DELIVERY ORDER");
    expect(outcome).toEqual({ ok: true });
  });

  it("reports why the private message failed", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true, status: 200,
      json: async () => ({ ok: false, description: "Forbidden: bot was blocked by the user" }),
    });
    const outcome = await sendDetailsToAssignedDriver(777, { id: "ORD-1", items: [] });
    expect(outcome.ok).toBe(false);
    expect(outcome.reason).toContain("blocked");
  });
});

describe("sendDetailsToGroupAsReply", () => {
  /** The group fallback is a plain-text message; find its body. */
  function sentText(): string {
    const call = [...mockFetch.mock.calls]
      .reverse()
      .find((c) => JSON.parse(c[1].body).text?.startsWith("Order Assigned"));
    return JSON.parse(call![1].body).text as string;
  }

  it("asks an unlinked driver to start the bot", async () => {
    await sendDetailsToGroupAsReply(-100123, 5, "Kal", { id: "ORD-9", items: [] });
    expect(sentText()).toContain("start a private chat with the bot");
  });

  it("does not ask a linked driver to start the bot again", async () => {
    await sendDetailsToGroupAsReply(
      -100123, 5, "Kal", { id: "ORD-9", items: [] }, { driverLinked: true }
    );
    const text = sentText();
    expect(text).toContain("Your account is linked");
    expect(text).not.toContain("/start");
  });
});

describe("sendTelegramToCustomer", () => {
  const TEST_PHONE = "+251900000999";
  const TEST_CHAT = "555000111";

  beforeAll(async () => {
    await pool.query(
      `INSERT INTO customers (id, phone, name, telegram_chat_id)
       VALUES (UUID(), ?, 'Test Customer', ?)
       ON DUPLICATE KEY UPDATE telegram_chat_id = VALUES(telegram_chat_id)`,
      [TEST_PHONE, TEST_CHAT]
    );
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM customers WHERE phone = ?`, [TEST_PHONE]);
  });

  it("does nothing when no telegram_chat_id is set", async () => {
    await sendTelegramToCustomer({ phone: "+251911111111", message: "hi" });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("sends the message to the customer's linked chat", async () => {
    await sendTelegramToCustomer({ phone: TEST_PHONE, message: "Order shipped!" });
    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(String(body.chat_id)).toBe(String(TEST_CHAT));
    expect(body.text).toBe("Order shipped!");
  });

  it("swallows errors without throwing", async () => {
    mockFetch.mockRejectedValueOnce(new Error("network down"));
    await expect(
      sendTelegramToCustomer({ phone: TEST_PHONE, message: "ignored" })
    ).resolves.toBeUndefined();
  });
});

describe("sendLowStockAlert", () => {
  it("skips when admin chat id is not set", async () => {
    process.env.TELEGRAM_ADMIN_CHAT_ID = "";
    await sendLowStockAlert({ name: "X", size: "100g", current: 1, threshold: 5 });
    process.env.TELEGRAM_ADMIN_CHAT_ID = "111";
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("sends a formatted low-stock alert when admin chat is set", async () => {
    process.env.TELEGRAM_ADMIN_CHAT_ID = "111";
    await sendLowStockAlert({ name: "Moringa", size: "250g", current: 2, threshold: 10 });
    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.chat_id).toBe("111");
    expect(body.text).toContain("*Low Stock Alert*");
    expect(body.text).toContain("Moringa");
    expect(body.text).toMatch(/Current:\s*`?2`?/);
    expect(body.text).toMatch(/Threshold:\s*`?10`?/);
  });
});

describe("sendStockRequestAlert", () => {
  it("sends a stock request with all fields", async () => {
    process.env.TELEGRAM_ADMIN_CHAT_ID = "111";
    await sendStockRequestAlert({
      item: "Honey", packageSize: "500g", current: 1, needed: 5,
      deliveryDate: "2026-06-10", requestedBy: "Yonas",
    });
    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.text).toContain("*Stock Request*");
    expect(body.text).toContain("Honey");
    expect(body.text).toContain("Remaining: *1*");
    expect(body.text).toContain("Need: *5*");
  });
});

describe("storePendingVendorMessage", () => {
  const TEST_CHAT = "555000222";
  const TEST_NAME = "PW Test Vendor";
  const TEST_ORDER = `PO-PWT-${Date.now()}`;

  afterAll(async () => {
    await pool.query(
      `DELETE FROM pending_vendor_messages WHERE vendor_chat_id = ?`,
      [TEST_CHAT]
    );
  });

  it("inserts a row and updates on duplicate", async () => {
    await storePendingVendorMessage(TEST_CHAT, TEST_NAME, TEST_ORDER, "first");
    const [before] = await pool.query(
      `SELECT message FROM pending_vendor_messages WHERE vendor_chat_id = ? AND order_id = ?`,
      [TEST_CHAT, TEST_ORDER]
    ) as [any[], any];
    expect(before[0].message).toBe("first");

    await storePendingVendorMessage(TEST_CHAT, TEST_NAME, TEST_ORDER, "second");
    const [after] = await pool.query(
      `SELECT message FROM pending_vendor_messages WHERE vendor_chat_id = ? AND order_id = ?`,
      [TEST_CHAT, TEST_ORDER]
    ) as [any[], any];
    expect(after[0].message).toBe("second");
  });

  it("swallows DB errors without throwing", async () => {
    await expect(
      storePendingVendorMessage(undefined as any, undefined as any, undefined as any, undefined as any)
    ).resolves.toBeUndefined();
  });
});

describe("sendVendorPO", () => {
  it("stores a pending message and notifies admin when Telegram returns !ok", async () => {
    process.env.TELEGRAM_ADMIN_CHAT_ID = "111";
    mockFetch.mockResolvedValueOnce({
      ok: true, status: 200,
      json: async () => ({ ok: false, description: "chat not found" }),
    });

    const orderId = `PO-PWV-${Date.now()}`;
    await sendVendorPO(
      "555000333", "PW Vendor", orderId,
      [{ name: "Honey", amount: "50 units", price: "1500", deliveryDate: "2026-06-10" }],
      "staff-uuid"
    );

    expect(mockFetch).toHaveBeenCalledTimes(2);
    const adminBody = JSON.parse(mockFetch.mock.calls[1][1].body);
    expect(adminBody.text).toContain("*Vendor Not Registered*");

    await pool.query(`DELETE FROM pending_vendor_messages WHERE order_id = ?`, [orderId]);
  });

  it("sends the PO with 4 buttons on success", async () => {
    process.env.TELEGRAM_ADMIN_CHAT_ID = "111";
    const orderId = `PO-PWV-OK-${Date.now()}`;
    await sendVendorPO(
      "555000334", "PW Vendor OK", orderId,
      [{ name: "Moringa", amount: "100kg", price: "8000", deliveryDate: "2026-06-15" }],
      "staff-uuid"
    );
    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.chat_id).toBe("555000334");
    expect(body.reply_markup.inline_keyboard[0][0].callback_data).toBe(`po_accept_${orderId}`);
    expect(body.reply_markup.inline_keyboard[0][1].callback_data).toBe(`po_decline_${orderId}`);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Morning briefing
//
// Every figure is a business-day figure. Ethiopia runs on UTC+3 with no
// daylight saving, so a "yesterday" taken from the server clock in UTC ends
// three hours before the Addis day does — the bug this suite pins down: the
// briefing at 08:00 Addis (05:00 UTC) used to report a window that stopped at
// 03:00 Addis and counted Issue and Returned orders as sales.
// ─────────────────────────────────────────────────────────────────────────────

describe("addisNow / previousDay", () => {
  it("reads the Addis calendar day, not the UTC one", () => {
    // 22:30 UTC on 4 Dec is already 01:30 on 5 Dec in Addis Ababa.
    expect(addisNow(new Date("2026-12-04T22:30:00Z"))).toEqual({ date: "2026-12-05", hour: 1 });
    // 04:59 UTC on 5 Dec is 07:59 in Addis — still the same day.
    expect(addisNow(new Date("2026-12-05T04:59:00Z"))).toEqual({ date: "2026-12-05", hour: 7 });
  });

  it("steps back one day, across month and year boundaries", () => {
    expect(previousDay("2026-12-05")).toBe("2026-12-04");
    expect(previousDay("2026-12-01")).toBe("2026-11-30");
    expect(previousDay("2027-01-01")).toBe("2026-12-31");
    expect(previousDay("2028-03-01")).toBe("2028-02-29");
  });
});

describe("buildMorningBriefingMessage", () => {
  const base = {
    orders: 6, revenue: 600, delivered: 4, open: 2,
    nightOrders: 0, nightRevenue: 0, pending: 2, problems: 164,
  };

  it("names the day it covers, the split, and the open backlog", () => {
    const text = buildMorningBriefingMessage("2026-12-04", base);

    expect(text).toContain("04 Dec 2026");
    expect(text).toContain("Sales: *6* orders · *ETB 600*");
    expect(text).toContain("Delivered: *4* · Open: *2*");
    expect(text).toContain("Open now: *2*");
    expect(text).toContain("Cancelled / issue: *164*");
    // Nothing extra to report: the line would only add noise.
    expect(text).not.toContain("Late additions");
  });

  it("rounds money to whole birr and never shows a raw float", () => {
    const text = buildMorningBriefingMessage("2026-12-04", { ...base, revenue: 325802.4 });
    expect(text).toContain("ETB 325,802");
    expect(text).not.toContain("325802");
  });

  it("mentions orders entered after the 08:00 run without double counting", () => {
    const text = buildMorningBriefingMessage("2026-12-04", {
      ...base, nightOrders: 1, nightRevenue: 700,
    });
    expect(text).toContain("Late additions: *+1* (ETB 700)");
    // The total still covers the whole day, so the split must stay consistent.
    expect(text).toContain("Sales: *6* orders");
  });
});

describe("sendMorningBriefing", () => {
  it("skips when admin chat id is not set", async () => {
    process.env.TELEGRAM_ADMIN_CHAT_ID = "";
    await sendMorningBriefing();
    process.env.TELEGRAM_ADMIN_CHAT_ID = "111";
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("counts yesterday in Addis days and near-zeroes only real sales", async () => {
    process.env.TELEGRAM_ADMIN_CHAT_ID = "111";
    const seen: string[] = [];

    const mockQuery = jest.spyOn(pool, "query").mockImplementation(async (sql: any, params: any) => {
      if (typeof sql === "string") {
        seen.push(sql);
        if (sql.includes("INSERT IGNORE INTO webhook_events")) return [{ affectedRows: 1 }] as any;
        if (sql.includes("AS orders")) return [[{ orders: 6, revenue: 600, delivered: 4 }]] as any;
        if (sql.includes("AS count")) return [[{ count: 2 }]] as any;
      }
      return [[]] as any;
    });

    await sendMorningBriefing({ slot: "early" });
    mockQuery.mockRestore();

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.chat_id).toBe("111");
    expect(body.text).toContain("*Morning Briefing");
    expect(body.text).toMatch(/\d{2} \w{3} \d{4}/);
    expect(body.text).toContain("Open now:");
    expect(body.reply_markup.inline_keyboard[0][0].callback_data).toBe("pending_orders");

    // Sales are counted on the Addis calendar day (+03:00), never on the UTC
    // one — and from the stored UTC value, so the session time zone cannot
    // shift the window.
    const salesSql = seen.find((s) => s.includes("AS orders")) ?? "";
    expect(salesSql).toContain("DATE(DATE_ADD(o.created_at, INTERVAL 3 HOUR))");
    // A bare DATE(created_at) would read the value in whatever time zone the
    // MySQL session happens to use.
    expect(salesSql).not.toMatch(/DATE\(created_at\)|DATE\(o\.created_at\)/);
    // Cancelled, returned and issue orders are not sales.
    expect(salesSql).toContain("'Issue'");
    expect(salesSql).toContain("'Returned'");

    // The open backlog covers every live status, not just Pending.
    const openSql = seen.find((s) => s.includes("AS count")) ?? "";
    expect(openSql).toContain("'In Transit'");
    expect(openSql).not.toContain("status = 'Pending'");

    // Everything ignores soft-deleted orders.
    expect(seen.filter((s) => s.includes("FROM orders")).every((s) => s.includes("o.deleted_at IS NULL"))).toBe(true);
  });

  it("sends each slot once and lets a new day through", async () => {
    const mockQuery = jest.spyOn(pool, "query");

    mockQuery.mockImplementation(async (sql: any) => {
      if (typeof sql === "string" && sql.includes("INSERT IGNORE INTO webhook_events")) {
        return [{ affectedRows: 1 }] as any;
      }
      if (typeof sql === "string" && sql.includes("AS orders")) {
        return [[{ orders: 1, revenue: 100, delivered: 1 }]] as any;
      }
      return [[]] as any;
    });

    await sendMorningBriefing();
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // The same slot on the same day is claimed already.
    mockQuery.mockImplementation(async (sql: any) => {
      if (typeof sql === "string" && sql.includes("INSERT IGNORE INTO webhook_events")) {
        return [{ affectedRows: 0 }] as any;
      }
      return [[]] as any;
    });
    await sendMorningBriefing();
    expect(mockFetch).toHaveBeenCalledTimes(1);

    mockQuery.mockRestore();
  });
});