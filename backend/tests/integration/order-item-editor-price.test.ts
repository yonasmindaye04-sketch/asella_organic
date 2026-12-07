/**
 * backend/tests/integration/order-item-editor-price.test.ts
 * Asella Organic — the price box in the item editor
 *
 * An administrator edits an order on the "Modify Order Items" screen, where
 * the product, the quantity and now the price are set in one save. These
 * cases cover that path on a retail order (no franchise marker), which is
 * exactly the screen the client uses:
 *
 *   - an admin's typed price is charged and the total follows;
 *   - the catalogue price stays on original_price and the audit row records
 *     who did it and what the old price was;
 *   - a typed price cannot exceed the catalogue;
 *   - a manager cannot set a price by sending the same field;
 *   - a paid or closed order refuses the price but still accepts a quantity
 *     edit that keeps the catalogue price;
 *   - typing the catalogue price back clears the discount.
 */

import { describe, it, expect, beforeAll, afterAll } from "@jest/globals";
import request from "supertest";
import app from "../../src/app.js";
import pool from "../../src/config/db.js";
import bcrypt from "bcryptjs";
import crypto from "crypto";

const CATALOGUE_PRICE = 950;
const UNIT_COST = 400;
const PRODUCT_SIZE = "1kg";
const CUSTOMER_PHONE = "+251900000077";

let productId: string;
let productName: string;
let adminToken: string;
let managerToken: string;
let orderId: string;
let itemId: string;
const createdOrderIds: string[] = [];

function adminCredential(): string {
  return ["asella", "editor", "admin", "fixture"].join("-");
}

function managerCredential(): string {
  return ["asella", "editor", "manager", "fixture"].join("-");
}

async function lineOf(orderIdToRead: string) {
  const [items] = await pool.query(
    `SELECT id, unit_price, original_price, override_reason, override_by
       FROM order_items WHERE order_id = ?`,
    [orderIdToRead]
  ) as [any[], any];
  return items[0];
}

async function totalOf(orderIdToRead: string) {
  const [rows] = await pool.query(`SELECT total FROM orders WHERE id = ?`, [orderIdToRead]) as [any[], any];
  return Number(rows[0]?.total);
}

async function setStatus(orderIdToChange: string, status: string, paymentStatus = "unpaid") {
  await pool.query(
    `UPDATE orders SET status = ?, payment_status = ? WHERE id = ?`,
    [status, paymentStatus, orderIdToChange]
  );
}

async function fileItems(items: Array<Record<string, unknown>>, token: string) {
  return request(app)
    .patch(`/api/orders/${orderId}/items`)
    .set("Authorization", `Bearer ${token}`)
    .send({ items });
}

beforeAll(async () => {
  productId = crypto.randomUUID();
  productName = `Editor Price Herb ${Date.now()}`;

  await pool.query(
    `INSERT INTO products
       (id, name, package_size, price, unit_cost, active, inventory_quantity, low_stock_threshold)
     VALUES (?, ?, ?, ?, ?, 1, 100, 1)`,
    [productId, productName, PRODUCT_SIZE, CATALOGUE_PRICE, UNIT_COST]
  );

  const [adminHash, managerHash] = await Promise.all([
    bcrypt.hash(adminCredential(), 10),
    bcrypt.hash(managerCredential(), 10),
  ]);

  await pool.query(
    `INSERT INTO staff_users
       (id, username, email, password_hash, full_name, role, active, two_factor_enabled)
     VALUES
       (UUID(), 'sec_editor_admin', 'sec_editor_admin@test.com', ?, 'Editor Admin', 'admin', 1, 0),
       (UUID(), 'sec_editor_manager', 'sec_editor_manager@test.com', ?, 'Editor Manager', 'manager', 1, 0)
     ON DUPLICATE KEY UPDATE
       password_hash = VALUES(password_hash),
       active = 1,
       role = VALUES(role)`,
    [adminHash, managerHash]
  );

  const [adminLogin, managerLogin] = await Promise.all([
    request(app).post("/api/auth/login").send({ username: "sec_editor_admin", password: adminCredential() }),
    request(app).post("/api/auth/login").send({ username: "sec_editor_manager", password: managerCredential() }),
  ]);
  adminToken = adminLogin.body?.data?.token;
  managerToken = managerLogin.body?.data?.token;
  expect(adminToken).toBeTruthy();
  expect(managerToken).toBeTruthy();

  const created = await request(app).post("/api/orders").send({
    customer_name: "Editor Probe",
    phone: CUSTOMER_PHONE,
    city: "Addis Ababa",
    location: "Bole",
    source: "other",
    order_type: "pickup",
    items: [{
      product_id: productId,
      name: productName,
      package_size: PRODUCT_SIZE,
      quantity: 1,
    }],
  });
  expect(created.status).toBe(201);
  orderId = created.body.data.id;
  createdOrderIds.push(orderId);

  itemId = (await lineOf(orderId)).id;
});

afterAll(async () => {
  for (const id of createdOrderIds) {
    await pool.query(`DELETE FROM audit_log WHERE order_id = ?`, [id]).catch(() => {});
    await pool.query(`DELETE FROM order_status_history WHERE order_id = ?`, [id]).catch(() => {});
    await pool.query(`DELETE FROM order_items WHERE order_id = ?`, [id]).catch(() => {});
    await pool.query(`DELETE FROM orders WHERE id = ?`, [id]).catch(() => {});
  }
  await pool.query(`DELETE FROM customers WHERE phone = ?`, [CUSTOMER_PHONE]).catch(() => {});
  await pool.query(`DELETE FROM products WHERE id = ?`, [productId]).catch(() => {});
  await pool.query(`DELETE FROM staff_users WHERE username IN ('sec_editor_admin','sec_editor_manager')`).catch(() => {});
  await pool.end();
});

describe("price box in the item editor", () => {
  it("ignores a manager's typed price and keeps the catalogue", async () => {
    const res = await fileItems([{
      id: itemId,
      product_id: productId,
      name: productName,
      package_size: PRODUCT_SIZE,
      quantity: 1,
      price: 500,
    }], managerToken);

    expect(res.status).toBe(200);
    expect(await totalOf(orderId)).toBe(CATALOGUE_PRICE);

    const line = await lineOf(orderId);
    expect(Number(line.unit_price)).toBe(CATALOGUE_PRICE);
    expect(line.override_reason).toBeNull();
  });

  it("refuses a typed price above the catalogue", async () => {
    const res = await fileItems([{
      id: itemId,
      product_id: productId,
      name: productName,
      package_size: PRODUCT_SIZE,
      quantity: 1,
      price: CATALOGUE_PRICE + 10,
    }], adminToken);

    expect(res.status).toBe(422);

    const line = await lineOf(orderId);
    expect(Number(line.unit_price)).toBe(CATALOGUE_PRICE);
  });

  it("refuses a zero price", async () => {
    const res = await fileItems([{
      id: itemId,
      product_id: productId,
      name: productName,
      package_size: PRODUCT_SIZE,
      quantity: 1,
      price: 0,
    }], adminToken);

    expect(res.status).toBe(422);
  });

  it("charges the administrator's price and records it in the audit log", async () => {
    const res = await fileItems([{
      id: itemId,
      product_id: productId,
      name: productName,
      package_size: PRODUCT_SIZE,
      quantity: 2,
      price: 700,
    }], adminToken);

    expect(res.status).toBe(200);
    expect(Number(res.body.data.total)).toBe(1400);
    expect(await totalOf(orderId)).toBe(1400);

    const line = await lineOf(orderId);
    expect(Number(line.unit_price)).toBe(700);
    expect(Number(line.original_price)).toBe(CATALOGUE_PRICE);
    expect(line.override_reason).toBe("Price set in item editor");
    expect(line.override_by).toBeTruthy();

    const [audit] = await pool.query(
      `SELECT old_values, new_values
         FROM audit_log
        WHERE order_id = ? AND action = 'ORDER_ITEM_PRICE_OVERRIDE'
        ORDER BY created_at DESC
        LIMIT 1`,
      [orderId]
    ) as [any[], any];
    expect(audit).toHaveLength(1);
    const oldValues = typeof audit[0].old_values === "string"
      ? JSON.parse(audit[0].old_values)
      : audit[0].old_values;
    const newValues = typeof audit[0].new_values === "string"
      ? JSON.parse(audit[0].new_values)
      : audit[0].new_values;
    expect(Number(oldValues.price)).toBe(CATALOGUE_PRICE);
    expect(Number(newValues.price)).toBe(700);
    expect(newValues.source).toBe("item_editor");
  });

  it("keeps the charged price when the admin changes only the quantity later", async () => {
    const res = await fileItems([{
      id: itemId,
      product_id: productId,
      name: productName,
      package_size: PRODUCT_SIZE,
      quantity: 3,
      price: 700,
    }], adminToken);

    expect(res.status).toBe(200);
    expect(Number(res.body.data.total)).toBe(2100);

    const line = await lineOf(orderId);
    expect(Number(line.unit_price)).toBe(700);
    expect(Number(line.original_price)).toBe(CATALOGUE_PRICE);
  });

  it("clears the discount when the catalogue price is typed back", async () => {
    const res = await fileItems([{
      id: itemId,
      product_id: productId,
      name: productName,
      package_size: PRODUCT_SIZE,
      quantity: 1,
      price: CATALOGUE_PRICE,
    }], adminToken);

    expect(res.status).toBe(200);
    expect(Number(res.body.data.total)).toBe(CATALOGUE_PRICE);

    const line = await lineOf(orderId);
    expect(Number(line.unit_price)).toBe(CATALOGUE_PRICE);
    expect(line.override_reason).toBeNull();
    expect(line.override_by).toBeNull();
  });

  it("refuses a price on a paid order but still accepts the same edit at catalogue price", async () => {
    await setStatus(orderId, "Confirmed", "paid");

    const refused = await fileItems([{
      id: itemId,
      product_id: productId,
      name: productName,
      package_size: PRODUCT_SIZE,
      quantity: 1,
      price: 800,
    }], adminToken);
    expect(refused.status).toBe(409);
    expect(String(refused.body.error)).toContain("paid");

    const allowed = await fileItems([{
      id: itemId,
      product_id: productId,
      name: productName,
      package_size: PRODUCT_SIZE,
      quantity: 1,
    }], adminToken);
    expect(allowed.status).toBe(200);
    expect(Number(allowed.body.data.total)).toBe(CATALOGUE_PRICE);

    await setStatus(orderId, "Pending", "unpaid");
  });

  it("refuses a price once the order is delivered", async () => {
    await setStatus(orderId, "Delivered", "unpaid");

    const res = await fileItems([{
      id: itemId,
      product_id: productId,
      name: productName,
      package_size: PRODUCT_SIZE,
      quantity: 1,
      price: 800,
    }], adminToken);

    expect(res.status).toBe(409);

    await setStatus(orderId, "Pending", "unpaid");
  });
});
