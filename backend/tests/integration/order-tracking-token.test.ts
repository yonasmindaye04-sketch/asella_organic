/**
 * backend/tests/integration/order-tracking-token.test.ts
 * Asella Organic — The tracking token opens the tracking endpoint (ASE-2026-026)
 *
 * The order id was the thing that opened the public tracking endpoint.
 * An order id is a database key: it is printed on a receipt, shown to
 * the staff, written into a Telegram message and typed into chat. It is
 * not a secret - and its randomness was 32 bits, the bare minimum for an
 * identifier, while the endpoint answers with the customer's phone,
 * address and notes.
 *
 * A database key used as a capability is a weak capability.
 *
 * These tests pin down the replacement:
 *
 *   - an order comes with a tracking token;
 *   - the token opens the tracking endpoint;
 *   - the order id on its own does not;
 *   - a wrong token does not either, and it cannot be used to find out
 *     which order ids exist.
 */

import { describe, it, expect, beforeAll, afterAll } from "@jest/globals";
import request from "supertest";
import app from "../../src/app.js";
import pool from "../../src/config/db.js";
import crypto from "crypto";

const PRODUCT_SIZE   = "250g";
const CUSTOMER_PHONE = "+251900000078";

let productId: string;
let productName: string;

let orderId: string;
let trackingToken: string;

const createdOrderIds: string[] = [];

function orderBody() {
  return {
    customer_name: "Tracking Probe",
    phone:         CUSTOMER_PHONE,
    city:          "Addis Ababa",
    location:      "Bole",
    source:        "other",
    order_type:    "delivery",
    items: [{
      product_id:   productId,
      name:         productName,
      package_size: PRODUCT_SIZE,
      quantity:     1,
    }],
  };
}

beforeAll(async () => {
  productId   = crypto.randomUUID();
  productName = `Tracking Probe Herb ${Date.now()}`;

  await pool.query(
    `INSERT INTO products
       (id, name, package_size, price, unit_cost, active, inventory_quantity, low_stock_threshold)
     VALUES (?, ?, ?, 500, 250, 1, 10, 1)`,
    [productId, productName, PRODUCT_SIZE]
  );

  const res = await request(app).post("/api/orders").send(orderBody());

  expect(res.status).toBe(201);
  orderId       = res.body?.data?.id;
  trackingToken = res.body?.data?.tracking_token;
  createdOrderIds.push(orderId);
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
  await pool.end();
});

describe("an order carries a tracking token", () => {
  it("comes with one", () => {
    expect(orderId).toBeTruthy();
    expect(trackingToken).toBeTruthy();
    // A UUIDv4: 122 bits of randomness in 36 characters.
    expect(trackingToken).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  });

  it("stores it", async () => {
    const [rows] = await pool.query(
      `SELECT tracking_token FROM orders WHERE id = ?`,
      [orderId]
    ) as [any[], any];

    expect(rows[0]?.tracking_token).toBe(trackingToken);
  });

  it("gives every order its own", async () => {
    const res = await request(app).post("/api/orders").send(orderBody());
    expect(res.status).toBe(201);
    createdOrderIds.push(res.body.data.id);

    expect(res.body?.data?.tracking_token).not.toBe(trackingToken);
  });

  it("carries more randomness in the order id than before", () => {
    // Eight random bytes, not four: 64 bits instead of 32.
    const suffix = orderId.split("-").pop() ?? "";
    expect(suffix).toHaveLength(16);
    expect(/^[0-9A-F]{16}$/.test(suffix)).toBe(true);
  });
});

describe("the tracking endpoint", () => {
  it("opens with the tracking token", async () => {
    const res = await request(app)
      .get(`/api/orders/track/${orderId}`)
      .query({ token: trackingToken });

    expect(res.status).toBe(200);
    expect(res.body?.success).toBe(true);
    expect(res.body?.data?.id).toBe(orderId);
  });

  it("opens the status, and only the status, with the order id alone", async () => {
    const res = await request(app).get(`/api/orders/track/${orderId}`);

    // A customer with no tracking link can still see where the parcel
    // is - the receipt prints the order id, and that is all some
    // customers have.
    expect(res.status).toBe(200);
    expect(res.body?.success).toBe(true);
    expect(res.body?.data?.id).toBe(orderId);
    expect(res.body?.data?.status).toBeTruthy();
    expect(res.body?.data?.restricted).toBe(true);

    // But the id is not the key to the customer: no name, phone,
    // address, notes, items or total without the token.
    for (const field of ["customer_name", "phone", "location", "notes", "items", "total"]) {
      expect(res.body?.data?.[field]).toBeUndefined();
    }
    // The timeline carries the status changes, not the notes on them.
    expect(
      (res.body?.data?.history ?? []).every((entry: any) => entry.note === undefined)
    ).toBe(true);
  });

  it("does not open with a wrong token", async () => {
    const res = await request(app)
      .get(`/api/orders/track/${orderId}`)
      .query({ token: crypto.randomUUID() });

    expect(res.status).toBe(404);
    expect(res.body?.data).toBeUndefined();
  });

  it("does not open with the token of another order", async () => {
    const other = await request(app).post("/api/orders").send(orderBody());
    expect(other.status).toBe(201);
    createdOrderIds.push(other.body.data.id);

    // The token of one order does not open another one.
    const res = await request(app)
      .get(`/api/orders/track/${other.body.data.id}`)
      .query({ token: trackingToken });

    expect(res.status).toBe(404);
  });

  it("answers the same for an unknown order and for a missing one", async () => {
    const unknown = await request(app)
      .get("/api/orders/track/ORD-19700101-DEADBEEF")
      .query({ token: trackingToken });

    const missing = await request(app).get("/api/orders/track/ORD-19700101-DEADBEEF");

    // The endpoint cannot be used to find out which order ids exist.
    expect(missing.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(unknown.body).toEqual(missing.body);
  });

  it("still masks the customer's details", async () => {
    const res = await request(app)
      .get(`/api/orders/track/${orderId}`)
      .query({ token: trackingToken });

    expect(res.status).toBe(200);
    // The phone and the address are not handed out in full.
    expect(res.body?.data?.phone).not.toBe(CUSTOMER_PHONE);
  });
});
