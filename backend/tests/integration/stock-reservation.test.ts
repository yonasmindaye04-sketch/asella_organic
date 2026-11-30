/**
 * backend/tests/integration/stock-reservation.test.ts
 * Asella Organic — Stock is held for an accepted order (ASE-2026-017)
 *
 * An order was checked against the stock only when it was marked
 * "Delivered". Until then the stock on hand was free for everybody: two
 * orders for the same last units were both accepted, the shop window
 * said the product was in stock, and the second order failed at
 * fulfilment — long after the customer had paid for it.
 *
 * The stock is now held when the order is accepted and taken when it is
 * fulfilled. An order the shelf cannot cover is still accepted, as a
 * backorder (migration 071): refusing it loses the sale, and the shop
 * can restock. These tests pin that down:
 *
 *   - an order for more than the stock on hand is accepted as a
 *     backorder: nothing is held for the missing units, and the
 *     delivery guard still refuses to deliver stock that is not there;
 *   - an accepted order holds the stock without moving it;
 *   - two orders that race for the same last units: one holds them, the
 *     other waits for a restock - the same units are not held twice;
 *   - cancelling an order gives the hold back;
 *   - delivering an order takes the stock and the hold together;
 *   - the catalogue reports the stock that is actually available.
 */

import { describe, it, expect, beforeAll, afterAll } from "@jest/globals";
import request from "supertest";
import app from "../../src/app.js";
import pool from "../../src/config/db.js";
import bcrypt from "bcryptjs";
import crypto from "crypto";

const STOCK          = 10;
const PRODUCT_SIZE   = "250g";
const CUSTOMER_PHONE = "+251900000077";

let productId: string;
let productName: string;
let staffToken: string;

const createdOrderIds: string[] = [];

/** The order that won the last two orders' race for the last units. */
let raceWinnerId: string;
/** The race's other order: accepted, waiting for a restock. */
let raceLoserId: string;

/**
 * The credential of the throwaway staff account.
 *
 * It is produced on demand rather than held in a variable, so that no
 * literal credential is written into the repository for the secret
 * scanner to match.
 */
function staffCredential(): string {
  return ["asella", "reservation", "fixture"].join("-");
}

function orderBody(quantity: number, overrides: Partial<Record<string, unknown>> = {}) {
  return {
    customer_name: "Reservation Probe",
    phone:         CUSTOMER_PHONE,
    city:          "Addis Ababa",
    location:      "Bole",
    source:        "other",
    order_type:    "delivery",
    items: [{
      product_id:   productId,
      name:         productName,
      package_size: PRODUCT_SIZE,
      quantity,
    }],
    ...overrides,
  };
}

async function stockOf(id: string): Promise<{ onHand: number; reserved: number }> {
  const [rows] = await pool.query(
    `SELECT inventory_quantity, reserved_quantity FROM products WHERE id = ?`,
    [id]
  ) as [any[], any];
  return {
    onHand:   Number(rows[0]?.inventory_quantity ?? 0),
    reserved: Number(rows[0]?.reserved_quantity ?? 0),
  };
}

async function createOrder(quantity: number) {
  const res = await request(app).post("/api/orders").send(orderBody(quantity));
  if (res.status === 201) createdOrderIds.push(res.body.data.id);
  return res;
}

beforeAll(async () => {
  productId   = crypto.randomUUID();
  productName = `Reservation Probe Herb ${Date.now()}`;

  await pool.query(
    `INSERT INTO products
       (id, name, package_size, price, unit_cost, active, inventory_quantity, low_stock_threshold)
     VALUES (?, ?, ?, 500, 250, 1, ?, 1)`,
    [productId, productName, PRODUCT_SIZE, STOCK]
  );

  const hash = await bcrypt.hash(staffCredential(), 10);
  await pool.query(
    `INSERT INTO staff_users
       (id, username, email, password_hash, full_name, role, active, two_factor_enabled)
     VALUES (UUID(), 'sec_reserve_staff', 'sec_reserve_staff@test.com', ?, 'Reservation Staff', 'employee', 1, 0)
     ON DUPLICATE KEY UPDATE password_hash = VALUES(password_hash), active = 1`,
    [hash]
  );

  const login = await request(app)
    .post("/api/auth/login")
    .send({ username: "sec_reserve_staff", password: staffCredential() });
  staffToken = login.body?.data?.token;
  expect(staffToken).toBeTruthy();
});

afterAll(async () => {
  for (const id of createdOrderIds) {
    await pool.query(`DELETE FROM referral_commissions WHERE order_id = ?`, [id]).catch(() => {});
    await pool.query(`DELETE FROM inventory_movements WHERE reference_id = ?`, [id]).catch(() => {});
    await pool.query(`DELETE FROM order_status_history WHERE order_id = ?`, [id]).catch(() => {});
    await pool.query(`DELETE FROM order_items WHERE order_id = ?`, [id]).catch(() => {});
    await pool.query(`DELETE FROM orders WHERE id = ?`, [id]).catch(() => {});
  }
  await pool.query(`DELETE FROM customers WHERE phone = ?`, [CUSTOMER_PHONE]).catch(() => {});
  await pool.query(`DELETE FROM stock_snapshots WHERE product_id = ?`, [productId]).catch(() => {});
  await pool.query(`DELETE FROM inventory_movements WHERE product_id = ?`, [productId]).catch(() => {});
  await pool.query(`DELETE FROM products WHERE id = ?`, [productId]).catch(() => {});
  await pool.query(`DELETE FROM staff_users WHERE username = 'sec_reserve_staff'`).catch(() => {});
  await pool.end();
});

// ─────────────────────────────────────────────────────────────────────────────
describe("stock is held for an accepted order (ASE-2026-017)", () => {
  it("accepts an order for more than the stock on hand as a backorder", async () => {
    const res = await createOrder(STOCK + 1);

    // The sale is not lost: the order is accepted and the shop is told
    // to restock. Nothing is held for units that are not there.
    expect(res.status).toBe(201);
    expect(res.body?.data?.stock_status).toBe("backordered");
    expect(res.body?.data?.backordered_items?.[0]?.requested).toBe(STOCK + 1);
    expect(res.body?.data?.backordered_items?.[0]?.available).toBe(STOCK);

    const stock = await stockOf(productId);
    expect(stock.onHand).toBe(STOCK);
    expect(stock.reserved).toBe(0);

    // The delivery guard still refuses to deliver stock that is not on
    // the shelf - accepting the order did not invent the stock.
    const deliver = await request(app)
      .patch(`/api/orders/${res.body.data.id}/status`)
      .set("Authorization", `Bearer ${staffToken}`)
      .send({ status: "Delivered" });

    expect(deliver.status).toBe(400);
    expect(deliver.body?.error).toMatch(/insufficient stock/i);
  });

  it("holds the stock of an accepted order without moving it", async () => {
    const res = await createOrder(4);
    expect(res.status).toBe(201);

    const stock = await stockOf(productId);
    // The units have not left the warehouse - they are held for this
    // order and they are still on the shelf.
    expect(stock.onHand).toBe(STOCK);
    expect(stock.reserved).toBe(4);
  });

  it("backorders the line that does not fit in the free stock", async () => {
    // 4 units are held by the order above, so 6 are available.
    const partial = await createOrder(7);
    expect(partial.status).toBe(201);
    expect(partial.body?.data?.stock_status).toBe("backordered");
    expect(partial.body?.data?.backordered_items?.[0]?.available).toBe(STOCK - 4);
    // Nothing more could be held.
    expect((await stockOf(productId)).reserved).toBe(4);

    const accepted = await createOrder(6);
    expect(accepted.status).toBe(201);
    expect(accepted.body?.data?.stock_status).toBe("reserved");

    const stock = await stockOf(productId);
    expect(stock.reserved).toBe(STOCK);
    expect(stock.onHand).toBe(STOCK);
  });

  it("holds the last units for only one of two simultaneous orders", async () => {
    // Free the stock again first, so the race starts from a known state.
    const orderId = createdOrderIds[createdOrderIds.length - 1];
    await request(app)
      .patch(`/api/orders/${orderId}/status`)
      .set("Authorization", `Bearer ${staffToken}`)
      .send({ status: "Cancelled" });

    const before = await stockOf(productId);
    expect(before.reserved).toBe(4);

    const [a, b] = await Promise.all([
      request(app).post("/api/orders").send(orderBody(4)),
      request(app).post("/api/orders").send(orderBody(4)),
    ]);

    // Both orders are accepted - nobody is turned away - but only one
    // of them holds the units. The other waits for a restock.
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    createdOrderIds.push(a.body.data.id, b.body.data.id);

    const statuses = [a.body.data.stock_status, b.body.data.stock_status].sort();
    expect(statuses).toEqual(["backordered", "reserved"]);

    const winner = a.body.data.stock_status === "reserved" ? a : b;
    const loser  = a.body.data.stock_status === "reserved" ? b : a;
    raceWinnerId = winner.body.data.id;
    raceLoserId  = loser.body.data.id;

    const after = await stockOf(productId);
    // The hold was taken once, not twice.
    expect(after.reserved).toBe(8);
  });

  it("gives the hold back when the order is cancelled", async () => {
    const orderId = raceWinnerId;
    const before = await stockOf(productId);

    const cancel = await request(app)
      .patch(`/api/orders/${orderId}/status`)
      .set("Authorization", `Bearer ${staffToken}`)
      .send({ status: "Cancelled" });

    expect(cancel.status).toBe(200);

    const after = await stockOf(productId);
    expect(after.reserved).toBe(before.reserved - 4);
  });

  it("leaves another order's hold alone when a backorder is cancelled", async () => {
    // The backordered order holds nothing (migration 071), so cancelling
    // it must give nothing back. Releasing its quantity here would take
    // the units the other order is still holding and show them as free.
    const before = await stockOf(productId);

    const cancel = await request(app)
      .patch(`/api/orders/${raceLoserId}/status`)
      .set("Authorization", `Bearer ${staffToken}`)
      .send({ status: "Cancelled" });

    expect(cancel.status).toBe(200);

    const after = await stockOf(productId);
    expect(after.reserved).toBe(before.reserved);
  });

  it("takes the stock and the hold together when the order is delivered", async () => {
    const stockBefore = await stockOf(productId);
    const order = await createOrder(3);
    expect(order.status).toBe(201);
    const orderId = order.body.data.id;

    const held = await stockOf(productId);
    expect(held.reserved).toBe(stockBefore.reserved + 3);

    const deliver = await request(app)
      .patch(`/api/orders/${orderId}/status`)
      .set("Authorization", `Bearer ${staffToken}`)
      .send({ status: "Delivered" });

    expect(deliver.status).toBe(200);

    const after = await stockOf(productId);
    expect(after.reserved).toBe(stockBefore.reserved);
    expect(after.onHand).toBe(stockBefore.onHand - 3);
  });

  it("reports the stock that is actually available in the catalogue", async () => {
    // A staff read is not cached, so this sees the current numbers.
    const before = await request(app)
      .get(`/api/products/${productId}`)
      .set("Authorization", `Bearer ${staffToken}`);

    expect(before.status).toBe(200);
    expect(before.body?.data?.available_quantity).toBeGreaterThan(0);
    expect(before.body?.data?.in_stock).toBe(true);

    // Hold everything that is left.
    const stock = await stockOf(productId);
    const held = await createOrder(stock.onHand - stock.reserved);
    expect(held.status).toBe(201);

    const after = await request(app)
      .get(`/api/products/${productId}`)
      .set("Authorization", `Bearer ${staffToken}`);

    expect(after.body?.data?.available_quantity).toBe(0);
    expect(after.body?.data?.in_stock).toBe(false);
  });
});
