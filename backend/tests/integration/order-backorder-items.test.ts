/**
 * backend/tests/integration/order-backorder-items.test.ts
 * Asella Organic — ASE-2026-030 regression
 *
 * orders.backorder_items is a JSON column. On MySQL 8 the driver hands it back
 * as a parsed array; on MariaDB (where JSON is an alias for LONGTEXT) it comes
 * back as the JSON text. The tracking drawer mapped over it and
 *   TypeError: (order.backorder_items ?? []).map is not a function
 * replaced the page with "Something went wrong" for every order with a
 * shortfall. The API normalises the column on the way out, so both read paths
 * must hand back an array.
 */

import request from "supertest";
import app from "../../src/app.js";
import pool from "../../src/config/db.js";
import bcrypt from "bcryptjs";
import crypto from "crypto";

let token: string;
let productId: string;
let orderId: string;
const PRODUCT_NAME = `Backorder Shape ${Date.now()}`;

beforeAll(async () => {
  const hash = await bcrypt.hash("IntTest123!", 10);
  const userId = crypto.randomUUID();
  await pool.query(
    `INSERT INTO staff_users (id, username, email, password_hash, full_name, role, active)
     VALUES (?, 'bo_shape_user', 'bo_shape@test.com', ?, 'Backorder Shape', 'admin', true)
     ON DUPLICATE KEY UPDATE password_hash = VALUES(password_hash)`,
    [userId, hash]
  );

  const loginRes = await request(app)
    .post("/api/auth/login")
    .send({ email: "bo_shape@test.com", password: "IntTest123!" });
  token = loginRes.body.data.token;

  // Zero stock, so any quantity is a shortfall.
  const productRes = await request(app)
    .post("/api/products")
    .set("Authorization", `Bearer ${token}`)
    .send({
      name: PRODUCT_NAME,
      package_size: "500g",
      price: 800,
      inventory_quantity: 0,
      low_stock_threshold: 5,
    });
  productId = productRes.body.data.id;
});

afterAll(async () => {
  if (orderId) {
    await pool.query(`DELETE FROM inventory_movements WHERE reference_id = ?`, [orderId]);
    await pool.query(`DELETE FROM order_items WHERE order_id = ?`, [orderId]);
    await pool.query(`DELETE FROM order_status_history WHERE order_id = ?`, [orderId]);
    await pool.query(`DELETE FROM audit_log WHERE order_id = ?`, [orderId]);
    await pool.query(`DELETE FROM orders WHERE id = ?`, [orderId]);
  }
  if (productId) {
    await pool.query(`DELETE FROM inventory_movements WHERE product_id = ?`, [productId]);
    await pool.query(`DELETE FROM stock_snapshots WHERE product_id = ?`, [productId]);
    await pool.query(`DELETE FROM products WHERE id = ?`, [productId]);
  }
  await pool.query(`DELETE FROM staff_users WHERE username = 'bo_shape_user'`);
  await pool.end();
});

describe("backorder_items reaches the drawer as an array", () => {
  it("accepts an order the shelf cannot cover", async () => {
    const res = await request(app)
      .post("/api/orders")
      .set("Authorization", `Bearer ${token}`)
      .send({
        source: "website",
        order_type: "delivery",
        customer_name: "Backorder Tester",
        phone: "+251999999998",
        city: "Addis Ababa",
        location: "Bole",
        items: [{
          name: PRODUCT_NAME,
          package_size: "500g",
          quantity: 3,
          unit_price: 800,
          product_id: productId,
        }],
      });

    expect(res.status).toBe(201);
    orderId = res.body.data.id;
    expect(res.body.data.stock_status).toBe("backordered");
  });

  it("returns the shortfall as an array on the detail endpoint", async () => {
    const res = await request(app)
      .get(`/api/orders/${orderId}`)
      .set("Authorization", `Bearer ${token}`);

    expect(res.status).toBe(200);
    const backorder = res.body.data.backorder_items;
    expect(Array.isArray(backorder)).toBe(true);
    expect(backorder).toHaveLength(1);
    expect(backorder[0]).toMatchObject({
      name: PRODUCT_NAME,
      package_size: "500g",
      requested: 3,
      available: 0,
    });
  });

  it("returns it as an array on the list endpoint too", async () => {
    const res = await request(app)
      .get("/api/orders")
      .query({ search: orderId, limit: "10" })
      .set("Authorization", `Bearer ${token}`);

    expect(res.status).toBe(200);
    const rows = res.body.data as Array<{ id: string; backorder_items: unknown }>;
    const row = rows.find((o) => o.id === orderId);
    expect(row).toBeDefined();
    expect(Array.isArray(row?.backorder_items)).toBe(true);
    expect(row?.backorder_items[0].name).toBe(PRODUCT_NAME);
  });
});
