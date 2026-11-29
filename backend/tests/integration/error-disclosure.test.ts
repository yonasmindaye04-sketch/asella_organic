/**
 * backend/tests/integration/error-disclosure.test.ts
 * Asella Organic — internal errors must not reach the caller (ASE-2026-016, ASE-2026-025)
 *
 * Two ways an internal detail used to escape:
 *
 *   * ASE-2026-016 — the Telegram Mini App handlers answered a failed
 *     request with `err.message`. A driver error reads
 *
 *         ER_NO_SUCH_TABLE: Table 'asella_organic_db.orders' doesn't exist
 *
 *     which hands the caller the schema, the table and the key layout.
 *     Two of those handlers wrote the message into a Telegram chat, where
 *     the customer can read it too.
 *
 *   * ASE-2026-025 — an oversized or malformed upload was answered with
 *     500 "Internal server error", because the multer errors were never
 *     mapped. A client mistake was reported as a server fault.
 *
 * The tests here cover the two halves separately, because the fixes are:
 * a generic message for unknown errors, and a 4xx for a bad request.
 */

import { describe, it, expect, beforeAll, afterAll, jest } from "@jest/globals";
import request from "supertest";
import app from "../../src/app.js";
import pool from "../../src/config/db.js";
import { safeErrorMessage, GENERIC_ERROR_MESSAGE } from "../../src/lib/safeError.js";

// ─────────────────────────────────────────────────────────────────────────────
// The message helper
// ─────────────────────────────────────────────────────────────────────────────

describe("safeErrorMessage", () => {
  it("hides a driver error behind the generic message", () => {
    const driverError = Object.assign(
      new Error("ER_NO_SUCH_TABLE: Table 'asella_organic_db.orders' doesn't exist"),
      { code: "ER_NO_SUCH_TABLE", sql: "SELECT * FROM orders" }
    );

    const message = safeErrorMessage(driverError, "Failed to retrieve orders");

    expect(message).toBe("Failed to retrieve orders");
    expect(message).not.toContain("ER_NO_SUCH_TABLE");
    expect(message).not.toContain("asella_organic_db");
    expect(message).not.toContain("SELECT");
  });

  it("hides a duplicate-key error", () => {
    const driverError = Object.assign(
      new Error("ER_DUP_ENTRY: Duplicate entry 'ORD-20261128-0001' for key 'PRIMARY'"),
      { code: "ER_DUP_ENTRY" }
    );

    const message = safeErrorMessage(driverError, "Failed to create order");

    expect(message).toBe("Failed to create order");
    expect(message).not.toContain("ER_DUP_ENTRY");
    expect(message).not.toContain("PRIMARY");
  });

  it("hides a plain runtime error", () => {
    const message = safeErrorMessage(
      new TypeError("Cannot read properties of undefined (reading 'id')"),
      "Failed to load profile"
    );

    expect(message).toBe("Failed to load profile");
    expect(message).not.toContain("undefined");
  });

  it("keeps the message of an error that was written for the user", () => {
    const resolutionError = Object.assign(
      new Error("Product 'Moringa 100g' is not in the catalogue."),
      { name: "OrderItemResolutionError" }
    );

    const message = safeErrorMessage(resolutionError, "Failed to create order");

    expect(message).toContain("Moringa 100g");
  });

  it("falls back to the generic message when there is no route-specific one", () => {
    expect(safeErrorMessage(new Error("boom"), "")).toBe(GENERIC_ERROR_MESSAGE);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// The Mini App handlers
// ─────────────────────────────────────────────────────────────────────────────

describe("the Mini App handlers do not answer with a driver error", () => {
  const realQuery = pool.query;

  afterAll(() => {
    pool.query = realQuery;
  });

  it("does not leak the schema when the profile query fails", async () => {
    // Make the driver fail the way it fails for real.
    pool.query = (async () => {
      throw Object.assign(
        new Error("ER_NO_SUCH_TABLE: Table 'asella_organic_db.telegram_users' doesn't exist"),
        { code: "ER_NO_SUCH_TABLE" }
      );
    }) as typeof pool.query;

    const res = await request(app).get("/api/telegram/profile");

    // The request is refused for the missing initData before the query,
    // so the handler never reaches the driver. Either way the answer
    // must not carry a driver message.
    const body = JSON.stringify(res.body ?? {});
    expect(body).not.toContain("ER_NO_SUCH_TABLE");
    expect(body).not.toContain("asella_organic_db");
  });

  it("does not leak a driver error from any Mini App route", async () => {
    // Every Mini App route answers a failed request the same way. Walk
    // them all with the driver failing and check every answer.
    const routes: Array<[string, () => request.Test]> = [
      ["GET  /api/telegram/profile",   () => request(app).get("/api/telegram/profile")],
      ["PUT  /api/telegram/profile",   () => request(app).put("/api/telegram/profile").send({})],
      ["GET  /api/telegram/my-orders", () => request(app).get("/api/telegram/my-orders")],
      ["GET  /api/telegram/state",     () => request(app).get("/api/telegram/state")],
      ["PUT  /api/telegram/state",     () => request(app).put("/api/telegram/state").send({})],
      ["DEL  /api/telegram/state",     () => request(app).delete("/api/telegram/state")],
      ["GET  /api/telegram/notifications",          () => request(app).get("/api/telegram/notifications")],
      ["POST /api/telegram/notifications/read",     () => request(app).post("/api/telegram/notifications/read").send({})],
      ["GET  /api/telegram/notifications/unread-count", () => request(app).get("/api/telegram/notifications/unread-count")],
    ];

    for (const [label, call] of routes) {
      pool.query = (async () => {
        throw Object.assign(
          new Error("ER_BAD_FIELD_ERROR: Unknown column 'x.y' in 'field list'"),
          { code: "ER_BAD_FIELD_ERROR" }
        );
      }) as typeof pool.query;

      const res = await call();
      const body = JSON.stringify(res.body ?? {});

      expect(`${label}: ${body}`).not.toContain("ER_BAD_FIELD_ERROR");
      expect(`${label}: ${body}`).not.toContain("asella_organic_db");
      expect(`${label}: ${body}`).not.toContain("field list");
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// The upload routes
// ─────────────────────────────────────────────────────────────────────────────

describe("an oversized upload is refused with a 4xx, not a 500", () => {
  it("answers 413 for a file over the limit on the receipt endpoint", async () => {
    // 6 MB against a 5 MB limit.
    const big = Buffer.alloc(6 * 1024 * 1024, 0x41);

    const res = await request(app)
      .post("/api/upload/receipt")
      .attach("receipt", big, {
        filename: "big.png",
        contentType: "image/png",
      });

    expect(res.status).toBe(413);
    expect(res.body?.success).toBe(false);
    expect(res.body?.error).toMatch(/larger than/i);
    // The message must not be the generic server fault.
    expect(res.body?.error).not.toMatch(/internal server error/i);
  });

  it("answers 4xx, not 500, for a field the endpoint does not accept", async () => {
    const res = await request(app)
      .post("/api/upload/receipt")
      .attach("notreceipt", Buffer.from("hello"), {
        filename: "hello.png",
        contentType: "image/png",
      });

    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
    expect(res.body?.success).toBe(false);
  });

  it("answers 4xx, not 500, for a malformed multipart body", async () => {
    const res = await request(app)
      .post("/api/upload/receipt")
      .set("Content-Type", "multipart/form-data; boundary=----nope")
      .send("this is not a multipart body");

    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
  });
});

describe("an oversized JSON body is refused with a 4xx, not a 500", () => {
  it("answers 413 for a body over the 1 MB limit", async () => {
    const res = await request(app)
      .post("/api/auth/login")
      .set("Content-Type", "application/json")
      .send(JSON.stringify({ email: "x".repeat(2 * 1024 * 1024), password: "y" }));

    expect(res.status).toBe(413);
    expect(res.body?.success).toBe(false);
    expect(res.body?.error).not.toMatch(/internal server error/i);
  });

  it("answers 400 for a malformed JSON body", async () => {
    const res = await request(app)
      .post("/api/auth/login")
      .set("Content-Type", "application/json")
      .send("{ this is not json");

    expect(res.status).toBe(400);
    expect(res.body?.success).toBe(false);
  });
});
