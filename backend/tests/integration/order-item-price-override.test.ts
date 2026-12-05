/**
 * backend/tests/integration/order-item-price-override.test.ts
 * Asella Organic — administrator-controlled negotiated order prices
 * (ASE-2026-029)
 *
 * Public order creation remains catalogue-priced (ASE-2026-001). This
 * suite covers the narrow, audited capability an administrator needs for
 * bulk/franchise orders:
 *
 *   - only an admin can set a negotiated line price;
 *   - the effective price and order total change together;
 *   - a reason is mandatory;
 *   - the price cannot exceed the catalogue snapshot;
 *   - the old price, new price and actor are written to audit_log;
 *   - a later manager quantity edit preserves the negotiated price;
 *   - paid/closed orders cannot be repriced retroactively.
 */

import { describe, it, expect, beforeAll, afterAll } from "@jest/globals";
import request from "supertest";
import app from "../../src/app.js";
import pool from "../../src/config/db.js";
import bcrypt from "bcryptjs";
import crypto from "crypto";

const CATALOGUE_PRICE = 800;
const UNIT_COST = 350;
const PRODUCT_SIZE = "500g";
const CUSTOMER_PHONE = "+251900000088";

let productId: string;
let productName: string;
let adminToken: string;
let managerToken: string;
let orderId: string;
let itemId: string;
const createdOrderIds: string[] = [];
// Reused by the repair-path cases below. Each fresh POST /api/orders spends
// one of the ten requests orderRateLimit allows per five minutes, and this
// file already uses the whole budget.
let statusBulkOrderId = "";
let legacyBulkOrderId = "";

function adminCredential(): string {
  return ["asella", "override", "admin", "fixture"].join("-");
}

function managerCredential(): string {
  return ["asella", "override", "manager", "fixture"].join("-");
}

beforeAll(async () => {
  productId = crypto.randomUUID();
  productName = `Override Probe Herb ${Date.now()}`;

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
       (UUID(), 'sec_override_admin', 'sec_override_admin@test.com', ?, 'Override Admin', 'admin', 1, 0),
       (UUID(), 'sec_override_manager', 'sec_override_manager@test.com', ?, 'Override Manager', 'manager', 1, 0)
     ON DUPLICATE KEY UPDATE
       password_hash = VALUES(password_hash),
       active = 1,
       role = VALUES(role)`,
    [adminHash, managerHash]
  );

  const [adminLogin, managerLogin] = await Promise.all([
    request(app).post("/api/auth/login").send({ username: "sec_override_admin", password: adminCredential() }),
    request(app).post("/api/auth/login").send({ username: "sec_override_manager", password: managerCredential() }),
  ]);
  adminToken = adminLogin.body?.data?.token;
  managerToken = managerLogin.body?.data?.token;
  expect(adminToken).toBeTruthy();
  expect(managerToken).toBeTruthy();

  const created = await request(app).post("/api/orders").send({
    customer_name: "Override Probe",
    phone: CUSTOMER_PHONE,
    city: "Addis Ababa",
    location: "Bole",
    source: "other",
    order_type: "pickup",
    notes: "Franchise Type: Cosmetics Store",
    items: [{
      product_id: productId,
      name: productName,
      package_size: PRODUCT_SIZE,
      quantity: 1,
    }],
  });
  expect(created.status).toBe(201);
  orderId = created.body.data.id;

  const [items] = await pool.query(
    `SELECT id FROM order_items WHERE order_id = ?`, [orderId]
  ) as [any[], any];
  itemId = items[0].id;
});

afterAll(async () => {
  for (const id of createdOrderIds) {
    await pool.query(`DELETE FROM audit_log WHERE order_id = ?`, [id]).catch(() => {});
    await pool.query(`DELETE FROM order_status_history WHERE order_id = ?`, [id]).catch(() => {});
    await pool.query(`DELETE FROM order_items WHERE order_id = ?`, [id]).catch(() => {});
    await pool.query(`DELETE FROM orders WHERE id = ?`, [id]).catch(() => {});
  }
  await pool.query(`DELETE FROM audit_log WHERE order_id = ?`, [orderId]).catch(() => {});
  await pool.query(`DELETE FROM order_status_history WHERE order_id = ?`, [orderId]).catch(() => {});
  await pool.query(`DELETE FROM order_items WHERE order_id = ?`, [orderId]).catch(() => {});
  await pool.query(`DELETE FROM orders WHERE id = ?`, [orderId]).catch(() => {});
  await pool.query(
    `DELETE FROM customers WHERE phone IN (?, ?, ?, ?, ?, ?, ?)`,
    [CUSTOMER_PHONE, "+251900000089", "+251900000087", "+251900000086", "+251900000085", "+251900000084", "+251900000083"]
  ).catch(() => {});
  await pool.query(`DELETE FROM products WHERE id = ?`, [productId]).catch(() => {});
  await pool.query(`DELETE FROM staff_users WHERE username IN ('sec_override_admin','sec_override_manager')`).catch(() => {});
  await pool.end();
});

function overrideBody(price: number, reason: string) {
  return {
    items: [{ item_id: itemId, price, reason }],
  };
}

describe("administrator negotiated order prices (ASE-2026-029)", () => {
  it("refuses a manager", async () => {
    const res = await request(app)
      .patch(`/api/orders/${orderId}/items/prices`)
      .set("Authorization", `Bearer ${managerToken}`)
      .send(overrideBody(700, "manager must not change this"));

    expect(res.status).toBe(403);
  });

  it("requires a reason", async () => {
    const res = await request(app)
      .patch(`/api/orders/${orderId}/items/prices`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ items: [{ item_id: itemId, price: 700 }] });

    expect(res.status).toBe(422);
  });

  it("refuses a price above the catalogue snapshot", async () => {
    const res = await request(app)
      .patch(`/api/orders/${orderId}/items/prices`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send(overrideBody(CATALOGUE_PRICE + 1, "must not mark above catalogue"));

    expect(res.status).toBe(422);
  });

  it("updates the charged price, order total and audit trail atomically", async () => {
    const res = await request(app)
      .patch(`/api/orders/${orderId}/items/prices`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send(overrideBody(700, "Wholesale volume discount"));

    expect(res.status).toBe(200);
    expect(Number(res.body.data.total)).toBe(700);

    const [items] = await pool.query(
      `SELECT unit_price, original_price, override_reason, override_by
         FROM order_items WHERE id = ?`,
      [itemId]
    ) as [any[], any];
    expect(Number(items[0].unit_price)).toBe(700);
    expect(Number(items[0].original_price)).toBe(CATALOGUE_PRICE);
    expect(items[0].override_reason).toBe("Wholesale volume discount");
    expect(items[0].override_by).toBeTruthy();

    const [orders] = await pool.query(
      `SELECT total FROM orders WHERE id = ?`, [orderId]
    ) as [any[], any];
    expect(Number(orders[0].total)).toBe(700);

    const [audit] = await pool.query(
      `SELECT old_values, new_values, actor, action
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
    expect(audit[0].actor).toBeTruthy();
  });

  it("preserves the negotiated price when a manager later changes quantity", async () => {
    const res = await request(app)
      .patch(`/api/orders/${orderId}/items`)
      .set("Authorization", `Bearer ${managerToken}`)
      .send({
        items: [{
          id: itemId,
          product_id: productId,
          name: productName,
          package_size: PRODUCT_SIZE,
          quantity: 2,
        }],
      });

    expect(res.status).toBe(200);
    expect(Number(res.body.data.total)).toBe(1400);

    const [items] = await pool.query(
      `SELECT id, unit_price, original_price, override_reason
         FROM order_items WHERE order_id = ?`,
      [orderId]
    ) as [any[], any];
    expect(items).toHaveLength(1);
    expect(Number(items[0].unit_price)).toBe(700);
    expect(Number(items[0].original_price)).toBe(CATALOGUE_PRICE);
    expect(items[0].override_reason).toBe("Wholesale volume discount");
  });

  it("refuses to reprice a paid order retroactively", async () => {
    await pool.query(
      `UPDATE orders SET payment_status = 'Paid' WHERE id = ?`, [orderId]
    );

    const res = await request(app)
      .patch(`/api/orders/${orderId}/items/prices`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send(overrideBody(650, "late correction"));

    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/paid order/i);
  });

  it("refuses a negotiated price on an order that is not bulk or franchise", async () => {
    const created = await request(app).post("/api/orders").send({
      customer_name: "Retail Probe",
      phone: "+251900000089",
      city: "Addis Ababa",
      location: "Bole",
      source: "website",
      order_type: "pickup",
      notes: "ordinary retail order",
      items: [{
        product_id: productId,
        name: productName,
        package_size: PRODUCT_SIZE,
        quantity: 1,
      }],
    });
    expect(created.status).toBe(201);
    const retailOrderId = created.body.data.id;
    createdOrderIds.push(retailOrderId);

    const [retailItems] = await pool.query(
      `SELECT id FROM order_items WHERE order_id = ?`, [retailOrderId]
    ) as [any[], any];

    const res = await request(app)
      .patch(`/api/orders/${retailOrderId}/items/prices`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        items: [{
          item_id: retailItems[0].id,
          price: 700,
          reason: "should not be allowed on a retail order",
        }],
      });

    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/bulk or franchise/i);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// A negotiated price given while the order is being created
// ─────────────────────────────────────────────────────────────────────────────

describe("administrator negotiated prices at order creation (ASE-2026-029)", () => {
  let createdOrderId = "";
  let createdItem: any;
  let createdOrderTotal: number;

  beforeAll(async () => {
    // The order is created by the admin session, so the route can see who
    // the caller is and attribute the price to them.
    const created = await request(app)
      .post("/api/orders")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        customer_name: "Creation Probe",
        phone: "+251900000087",
        city: "Addis Ababa",
        location: "Bole",
        source: "other",
        order_type: "pickup",
        notes: "Franchise Type: Retail Store",
        items: [{
          product_id: productId,
          name: productName,
          package_size: PRODUCT_SIZE,
          quantity: 2,
        }],
        negotiated_prices: [{
          product_id: productId,
          name: productName,
          package_size: PRODUCT_SIZE,
          price: 700,
          reason: "Creation-time volume discount",
        }],
      });
    expect(created.status).toBe(201);
    createdOrderId = created.body.data.id;
    createdOrderIds.push(createdOrderId);

    const [items] = await pool.query(
      `SELECT id, unit_price, original_price, override_reason, override_by
         FROM order_items WHERE order_id = ?`,
      [createdOrderId]
    ) as [any[], any];
    createdItem = items[0];
    createdOrderTotal = Number(created.body.data.total);
  });

  it("charges the negotiated price and keeps the catalogue price as the original", () => {
    expect(Number(createdItem.unit_price)).toBe(700);
    expect(Number(createdItem.original_price)).toBe(CATALOGUE_PRICE);
    expect(createdItem.override_reason).toBe("Creation-time volume discount");
    expect(createdItem.override_by).toBeTruthy();
    expect(createdOrderTotal).toBe(1400);
  });

  it("writes the creation-time negotiation to the audit log", async () => {
    const [audit] = await pool.query(
      `SELECT old_values, new_values, actor, action
         FROM audit_log
        WHERE order_id = ? AND action = 'ORDER_ITEM_PRICE_OVERRIDE'`,
      [createdOrderId]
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
    expect(audit[0].actor).toBeTruthy();
  });

  it("gives each line its own price when the same product is on the order twice", async () => {
    // Two lines, one product. Each negotiated price has to land on its
    // own line; otherwise both prices land on the first line and the
    // second line keeps the catalogue price.
    //
    // The order is classified by the column alone (the notes carry no
    // marker). That also proves the creation-time gate reads the column:
    // a schema refusal for price 0 would be rejected before the route ran
    // and would not prove it.
    const res = await request(app)
      .post("/api/orders")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        customer_name: "Duplicate Line Probe",
        phone: "+251900000084",
        city: "Addis Ababa",
        location: "Bole",
        source: "other",
        order_type: "pickup",
        franchise_type: "Retail Store",
        notes: "no legacy marker here",
        items: [{
          product_id: productId,
          name: productName,
          package_size: PRODUCT_SIZE,
          quantity: 1,
        }, {
          product_id: productId,
          name: productName,
          package_size: PRODUCT_SIZE,
          quantity: 1,
        }],
        negotiated_prices: [{
          product_id: productId,
          name: productName,
          package_size: PRODUCT_SIZE,
          price: 750,
          reason: "First line discount",
        }, {
          product_id: productId,
          name: productName,
          package_size: PRODUCT_SIZE,
          price: 700,
          reason: "Second line discount",
        }],
      });

    expect(res.status).toBe(201);
    createdOrderIds.push(res.body.data.id);
    expect(Number(res.body.data.total)).toBe(1450);

    const [items] = await pool.query(
      `SELECT unit_price, override_reason FROM order_items
        WHERE order_id = ? ORDER BY unit_price DESC`,
      [res.body.data.id]
    ) as [any[], any];
    expect(items).toHaveLength(2);
    expect(Number(items[0].unit_price)).toBe(750);
    expect(items[0].override_reason).toBe("First line discount");
    expect(Number(items[1].unit_price)).toBe(700);
    expect(items[1].override_reason).toBe("Second line discount");

    const [orders] = await pool.query(
      `SELECT franchise_type FROM orders WHERE id = ?`, [res.body.data.id]
    ) as [any[], any];
    expect(orders[0].franchise_type).toBe("Retail Store");
  });

  it("refuses the same field from a manager", async () => {
    const res = await request(app)
      .post("/api/orders")
      .set("Authorization", `Bearer ${managerToken}`)
      .send({
        customer_name: "Manager Probe",
        phone: "+251900000086",
        city: "Addis Ababa",
        location: "Bole",
        source: "other",
        order_type: "pickup",
        notes: "Franchise Type: Retail Store",
        items: [{
          product_id: productId,
          name: productName,
          package_size: PRODUCT_SIZE,
          quantity: 1,
        }],
        negotiated_prices: [{
          product_id: productId,
          name: productName,
          package_size: PRODUCT_SIZE,
          price: 700,
          reason: "manager must not change this",
        }],
      });

    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/administrators only/i);
  });

  it("refuses the field from an anonymous caller", async () => {
    // Refused, not ignored. An administrator whose session had not
    // attached must be told that the negotiated price was not applied,
    // rather than receiving a catalogue-priced order with no warning.
    const res = await request(app)
      .post("/api/orders")
      .send({
        customer_name: "Anonymous Probe",
        phone: "+251900000085",
        city: "Addis Ababa",
        location: "Bole",
        source: "other",
        order_type: "pickup",
        notes: "Franchise Type: Retail Store",
        items: [{
          product_id: productId,
          name: productName,
          package_size: PRODUCT_SIZE,
          quantity: 1,
        }],
        negotiated_prices: [{
          product_id: productId,
          name: productName,
          package_size: PRODUCT_SIZE,
          price: 1,
          reason: "anonymous must not change this",
        }],
      });

    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/administrators only/i);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// The bulk/franchise marker must outlive a status change (migration 073)
//
// A bulk order used to be identified only by "Franchise Type: X" in the
// notes. PATCH /:id/status replaced the whole notes column, so the first
// time the order moved it became a retail order: the admin price panel
// vanished and PATCH /:id/items/prices answered 403 forever.
// ─────────────────────────────────────────────────────────────────────────────

describe("franchise classification survives status changes", () => {
  const STATUS_PROBE_PHONE = "+251900000083";
  let bulkOrderId = "";
  let bulkItemId = "";

  function orderPayload(overrides: Record<string, unknown> = {}) {
    return {
      customer_name: "Status Probe",
      phone: STATUS_PROBE_PHONE,
      city: "Addis Ababa",
      location: "Bole",
      source: "other",
      order_type: "pickup",
      notes: "Call before delivery",
      items: [{
        product_id: productId,
        name: productName,
        package_size: PRODUCT_SIZE,
        quantity: 1,
      }],
      ...overrides,
    };
  }

  beforeAll(async () => {
    const created = await request(app)
      .post("/api/orders")
      .set("Authorization", `Bearer ${adminToken}`)
      .send(orderPayload({ franchise_type: "Distributor" }));
    expect(created.status).toBe(201);
    bulkOrderId = created.body.data.id;
    statusBulkOrderId = bulkOrderId;
    createdOrderIds.push(bulkOrderId);

    const [rows] = await pool.query(
      `SELECT id FROM order_items WHERE order_id = ?`, [bulkOrderId]
    ) as [any[], any];
    bulkItemId = rows[0].id;
  });

  it("stores the franchise type on the order, not only in the notes", async () => {
    const [rows] = await pool.query(
      `SELECT franchise_type, notes FROM orders WHERE id = ?`, [bulkOrderId]
    ) as [any[], any];
    expect(rows[0].franchise_type).toBe("Distributor");
    expect(rows[0].notes).toBe("Call before delivery");
  });

  it("appends a status note instead of replacing the notes", async () => {
    const res = await request(app)
      .patch(`/api/orders/${bulkOrderId}/status`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ status: "Processing", note: "[Status → Processing by test]" });

    expect(res.status).toBe(200);

    const [rows] = await pool.query(
      `SELECT notes, franchise_type FROM orders WHERE id = ?`, [bulkOrderId]
    ) as [any[], any];
    expect(rows[0].notes).toContain("Call before delivery");
    expect(rows[0].notes).toContain("[Status → Processing by test]");
    expect(rows[0].franchise_type).toBe("Distributor");
  });

  it("still accepts a negotiated price after the status changed", async () => {
    const res = await request(app)
      .patch(`/api/orders/${bulkOrderId}/items/prices`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        items: [{
          item_id: bulkItemId,
          price: 700,
          reason: "Volume discount agreed after confirmation",
        }],
      });

    expect(res.status).toBe(200);
    expect(Number(res.body.data.total)).toBe(700);
  });

  it("refuses a zero negotiated price", async () => {
    const res = await request(app)
      .patch(`/api/orders/${bulkOrderId}/items/prices`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ items: [{ item_id: bulkItemId, price: 0, reason: "must not become free" }] });

    expect(res.status).toBe(422);
  });

  it("refuses a zero price at creation", async () => {
    const res = await request(app)
      .post("/api/orders")
      .set("Authorization", `Bearer ${adminToken}`)
      .send(orderPayload({
        franchise_type: "Distributor",
        negotiated_prices: [{
          product_id: productId,
          name: productName,
          package_size: PRODUCT_SIZE,
          price: 0,
          reason: "must not become free",
        }],
      }));

    expect(res.status).toBe(422);
  });

  it("backfills the marker from notes for a client that only sends the legacy field", async () => {
    const res = await request(app)
      .post("/api/orders")
      .send(orderPayload({
        notes: "Franchise Type: Pharmacy\nDeliver to the back door",
      }));

    expect(res.status).toBe(201);
    createdOrderIds.push(res.body.data.id);
    legacyBulkOrderId = res.body.data.id;

    const [rows] = await pool.query(
      `SELECT franchise_type, notes FROM orders WHERE id = ?`, [res.body.data.id]
    ) as [any[], any];
    expect(rows[0].franchise_type).toBe("Pharmacy");
    expect(rows[0].notes).toContain("Deliver to the back door");
  });

  it("lets an administrator classify an existing retail order, then reprice it", async () => {
    const retail = await request(app)
      .post("/api/orders")
      .send(orderPayload({ notes: "ordinary retail order" }));
    expect(retail.status).toBe(201);
    const retailOrderId = retail.body.data.id;
    createdOrderIds.push(retailOrderId);

    const [items] = await pool.query(
      `SELECT id FROM order_items WHERE order_id = ?`, [retailOrderId]
    ) as [any[], any];
    const retailItemId = items[0].id;

    const before = await request(app)
      .patch(`/api/orders/${retailOrderId}/items/prices`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ items: [{ item_id: retailItemId, price: 700, reason: "not a bulk order yet" }] });
    expect(before.status).toBe(403);

    const classify = await request(app)
      .patch(`/api/orders/${retailOrderId}/franchise-type`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ franchise_type: "Retail Store" });
    expect(classify.status).toBe(200);

    const [rows] = await pool.query(
      `SELECT franchise_type FROM orders WHERE id = ?`, [retailOrderId]
    ) as [any[], any];
    expect(rows[0].franchise_type).toBe("Retail Store");

    const [audit] = await pool.query(
      `SELECT old_values, new_values, actor
         FROM audit_log
        WHERE order_id = ? AND action = 'ORDER_FRANCHISE_TYPE_UPDATED'
        ORDER BY created_at DESC LIMIT 1`,
      [retailOrderId]
    ) as [any[], any];
    expect(audit).toHaveLength(1);
    const newValues = typeof audit[0].new_values === "string"
      ? JSON.parse(audit[0].new_values)
      : audit[0].new_values;
    expect(newValues.franchise_type).toBe("Retail Store");
    expect(audit[0].actor).toBeTruthy();

    const after = await request(app)
      .patch(`/api/orders/${retailOrderId}/items/prices`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ items: [{ item_id: retailItemId, price: 700, reason: "now a bulk order" }] });
    expect(after.status).toBe(200);
  });

  it("refuses the classification from a manager", async () => {
    const res = await request(app)
      .patch(`/api/orders/${bulkOrderId}/franchise-type`)
      .set("Authorization", `Bearer ${managerToken}`)
      .send({ franchise_type: "Pharmacy" });

    expect(res.status).toBe(403);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Repair paths: status updates without a note, clearing, reclassifying
// ─────────────────────────────────────────────────────────────────────────────
//
// These cases reuse orders created above rather than creating their own.
// POST /api/orders is capped at ten requests per five minutes per address
// (orderRateLimit), and this file spends the whole budget on the cases that
// genuinely need a fresh order.

describe("franchise classification — repair paths", () => {
  it("keeps the notes when a status change carries no note", async () => {
    const [before] = await pool.query(
      `SELECT notes FROM orders WHERE id = ?`, [statusBulkOrderId]
    ) as [any[], any];

    const res = await request(app)
      .patch(`/api/orders/${statusBulkOrderId}/status`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ status: "Packed" });

    expect(res.status).toBe(200);

    const [after] = await pool.query(
      `SELECT notes, franchise_type, status FROM orders WHERE id = ?`,
      [statusBulkOrderId]
    ) as [any[], any];
    expect(after[0].notes).toBe(before[0].notes);
    expect(after[0].franchise_type).toBe("Distributor");
    expect(after[0].status).toBe("Packed");
  });

  it("refuses to clear the marker while a negotiated price exists", async () => {
    const res = await request(app)
      .patch(`/api/orders/${statusBulkOrderId}/franchise-type`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ franchise_type: null });

    expect(res.status).toBe(409);

    const [rows] = await pool.query(
      `SELECT franchise_type FROM orders WHERE id = ?`, [statusBulkOrderId]
    ) as [any[], any];
    expect(rows[0].franchise_type).toBe("Distributor");
  });

  it("rejects a blank classification", async () => {
    const res = await request(app)
      .patch(`/api/orders/${legacyBulkOrderId}/franchise-type`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ franchise_type: "   " });

    expect(res.status).toBe(422);
  });

  it("returns 404 for an order that does not exist", async () => {
    const res = await request(app)
      .patch("/api/orders/ORD-19700101-DOESNOTEXIST/franchise-type")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ franchise_type: "Pharmacy" });

    expect(res.status).toBe(404);
  });

  it("clears an unrepriced marker, removes the notes line and re-locks pricing", async () => {
    const clear = await request(app)
      .patch(`/api/orders/${legacyBulkOrderId}/franchise-type`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ franchise_type: null });

    expect(clear.status).toBe(200);
    expect(clear.body.data.franchise_type).toBeNull();

    const [orders] = await pool.query(
      `SELECT franchise_type, notes FROM orders WHERE id = ?`, [legacyBulkOrderId]
    ) as [any[], any];
    expect(orders[0].franchise_type).toBeNull();
    // The legacy marker line is gone; the rest of the note survives, so a
    // cleared order cannot be resurrected by the fallback path.
    expect(orders[0].notes).toBe("Deliver to the back door");

    const [lines] = await pool.query(
      `SELECT id FROM order_items WHERE order_id = ?`, [legacyBulkOrderId]
    ) as [any[], any];

    const repricing = await request(app)
      .patch(`/api/orders/${legacyBulkOrderId}/items/prices`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        items: [{
          item_id: lines[0].id,
          price: 700,
          reason: "should not be allowed after clearing",
        }],
      });

    expect(repricing.status).toBe(403);
    expect(repricing.body.error).toMatch(/bulk or franchise/i);
  });

  it("reclassifies a cleared order and audits both values", async () => {
    const res = await request(app)
      .patch(`/api/orders/${legacyBulkOrderId}/franchise-type`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ franchise_type: "Distributor" });

    expect(res.status).toBe(200);

    const [audit] = await pool.query(
      `SELECT old_values, new_values FROM audit_log
        WHERE order_id = ? AND action = 'ORDER_FRANCHISE_TYPE_UPDATED'
        ORDER BY id DESC LIMIT 2`,
      [legacyBulkOrderId]
    ) as [any[], any];
    expect(audit).toHaveLength(2);

    const parse = (value: unknown) => typeof value === "string" ? JSON.parse(value) : value;
    expect(parse(audit[0].new_values).franchise_type).toBe("Distributor");
    expect(parse(audit[0].old_values).franchise_type).toBeNull();
    expect(parse(audit[1].new_values).franchise_type).toBeNull();
    expect(parse(audit[1].new_values).notes).toBe("Deliver to the back door");
  });

  it("reprices the reclassified order", async () => {
    const [lines] = await pool.query(
      `SELECT id FROM order_items WHERE order_id = ?`, [legacyBulkOrderId]
    ) as [any[], any];

    const res = await request(app)
      .patch(`/api/orders/${legacyBulkOrderId}/items/prices`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        items: [{
          item_id: lines[0].id,
          price: 650,
          reason: "Franchise rate confirmed after classification",
        }],
      });

    expect(res.status).toBe(200);
    expect(Number(res.body.data.total)).toBe(650);

    const [rows] = await pool.query(
      `SELECT unit_price FROM order_items WHERE order_id = ?`, [legacyBulkOrderId]
    ) as [any[], any];
    expect(Number(rows[0].unit_price)).toBe(650);
  });
});


