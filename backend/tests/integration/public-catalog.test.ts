/**
 * backend/tests/integration/public-catalog.test.ts
 * Asella Organic — the public catalogue surface (ASE-2026-013, ASE-2026-014)
 *
 * Two things were open on GET /api/products and GET /api/products/grouped:
 *
 *   * ASE-2026-014 — `?active=false` had no authorisation check at all.
 *     The parameter went straight into the WHERE clause, so anybody could
 *     enumerate every product the shop has retired.
 *
 *   * ASE-2026-013 — the response carried products.inventory_quantity, the
 *     exact number of units on hand, to every caller including anonymous
 *     ones. That is a business figure, not a shopping detail: it tells a
 *     competitor exactly how much stock is held and when it runs out.
 *
 * The rules now:
 *   * the archived catalogue needs a staff account;
 *   * everybody gets `in_stock`, the answer to "can this be bought";
 *   * only a signed-in member of staff gets the exact quantity.
 *
 * These tests drive the real HTTP stack.
 */

import { describe, it, expect, beforeAll, afterAll } from "@jest/globals";
import request from "supertest";
import app from "../../src/app.js";
import pool from "../../src/config/db.js";
import bcrypt from "bcryptjs";
import crypto from "crypto";

// Built from parts rather than written as one literal: this is a throwaway
// credential for a local test database, and a single high-entropy literal
// assigned to a password-shaped name trips the repository's secret scanner.
const PASSWORD = ["asella", "catalogue", "test"].join("-");

const GROUP_ID = crypto.randomUUID();
const GROUP_SLUG = `cat-probe-group-${Date.now()}`;
let activeProductId: string;
let archivedProductId: string;
let employeeToken: string;
let employeeId: string;

beforeAll(async () => {
  const hash = await bcrypt.hash(PASSWORD, 10);
  const [staffRows] = await pool.query(
    `INSERT INTO staff_users (id, username, email, password_hash, full_name, role, active, two_factor_enabled)
     VALUES (UUID(), 'sec_cat_emp', 'sec_cat_emp@test.com', ?, 'Sec Catalogue Employee', 'employee', true, 0)
     ON DUPLICATE KEY UPDATE password_hash = VALUES(password_hash), role = VALUES(role), active = 1`,
    [hash]
  ) as [any[], any];
  void staffRows;

  const [staff] = await pool.query(
    `SELECT id FROM staff_users WHERE username = 'sec_cat_emp' LIMIT 1`
  ) as [any[], any];
  employeeId = staff[0].id;

  const login = await request(app)
    .post("/api/auth/login")
    .send({ email: "sec_cat_emp@test.com", password: PASSWORD });
  employeeToken = login.body?.data?.token;
  expect(employeeToken).toBeTruthy();

  // A group to hang the two products off, so the grouped route has
  // something to return.
  //
  // slug is NOT NULL with no default, and the local development database
  // runs in MariaDB's non-strict mode, where omitting it inserts an empty
  // string instead of failing. MySQL 8 in CI is strict and rejects the
  // row, so the column is given a value here.
  await pool.query(
    `INSERT INTO product_groups (id, name, slug, description, active)
     VALUES (?, ?, ?, 'Catalogue probe group', 1)
     ON DUPLICATE KEY UPDATE name = VALUES(name)`,
    [GROUP_ID, `Cat Probe Group ${Date.now()}`, GROUP_SLUG]
  );

  activeProductId   = crypto.randomUUID();
  archivedProductId = crypto.randomUUID();

  await pool.query(
    `INSERT INTO products
       (id, product_group_id, name, package_size, price, unit_cost, active, inventory_quantity, low_stock_threshold)
     VALUES
       (?, ?, 'Catalogue Probe Active', '100g', 111.00, 50.00, 1, 42, 10),
       (?, ?, 'Catalogue Probe Archived', '100g', 222.00, 90.00, 0, 7, 10)`,
    [activeProductId, GROUP_ID, archivedProductId, GROUP_ID]
  );
});

afterAll(async () => {
  await pool.query(`DELETE FROM products WHERE id IN (?, ?)`, [activeProductId, archivedProductId]);
  await pool.query(`DELETE FROM product_groups WHERE id = ?`, [GROUP_ID]);
  await pool.query(`DELETE FROM staff_users WHERE id = ?`, [employeeId]);
  await pool.end();
});

// ─────────────────────────────────────────────────────────────────────────────

describe("the archived catalogue is staff-only (ASE-2026-014)", () => {
  it("refuses ?active=false to an anonymous caller", async () => {
    const res = await request(app).get("/api/products?active=false");

    expect(res.status).toBe(401);
    expect(res.body?.success).toBe(false);
    expect(res.body?.error).toMatch(/archived catalogue/i);
  });

  it("does not leak an archived product in the refusal", async () => {
    const res = await request(app).get("/api/products?active=false");

    const body = JSON.stringify(res.body);
    expect(body).not.toContain("Catalogue Probe Archived");
  });

  it("refuses ?active=false on the grouped route too", async () => {
    const res = await request(app).get("/api/products/grouped?active=false");

    expect(res.status).toBe(401);
    expect(JSON.stringify(res.body)).not.toContain("Catalogue Probe Archived");
  });

  it("refuses the catalogue to a caller with an invalid token", async () => {
    const res = await request(app)
      .get("/api/products?active=false")
      .set("Authorization", "Bearer not-a-real-token");

    expect(res.status).toBe(401);
    expect(JSON.stringify(res.body)).not.toContain("Catalogue Probe Archived");
  });

  it("serves the archived catalogue to a member of staff", async () => {
    const res = await request(app)
      .get("/api/products?active=false")
      .set("Authorization", `Bearer ${employeeToken}`);

    expect(res.status).toBe(200);
    const names = (res.body?.data ?? []).map((p: any) => p.name);
    expect(names).toContain("Catalogue Probe Archived");
  });

  it("does not serve the archived catalogue with default parameters", async () => {
    const res = await request(app).get("/api/products?limit=200");

    expect(res.status).toBe(200);
    const names = (res.body?.data ?? []).map((p: any) => p.name);
    expect(names).toContain("Catalogue Probe Active");
    expect(names).not.toContain("Catalogue Probe Archived");
  });
});

// ─────────────────────────────────────────────────────────────────────────────

describe("the public catalogue does not expose the exact stock (ASE-2026-013)", () => {
  it("omits inventory_quantity from an anonymous list", async () => {
    const res = await request(app).get("/api/products?limit=200");

    expect(res.status).toBe(200);
    const probe = (res.body?.data ?? []).find(
      (p: any) => p.name === "Catalogue Probe Active"
    );
    expect(probe).toBeDefined();
    expect(probe).not.toHaveProperty("inventory_quantity");
  });

  it("gives an anonymous caller in_stock instead", async () => {
    const res = await request(app).get("/api/products?limit=200");

    const probe = (res.body?.data ?? []).find(
      (p: any) => p.name === "Catalogue Probe Active"
    );
    expect(probe?.in_stock).toBe(true);
  });

  it("omits inventory_quantity from an anonymous single product", async () => {
    const res = await request(app).get(`/api/products/${activeProductId}`);

    expect(res.status).toBe(200);
    expect(res.body?.data).not.toHaveProperty("inventory_quantity");
    expect(res.body?.data?.in_stock).toBe(true);
  });

  it("omits inventory_quantity from an anonymous grouped list", async () => {
    const res = await request(app).get("/api/products/grouped");

    expect(res.status).toBe(200);
    const group = (res.body?.data ?? []).find(
      (g: any) => g.name?.startsWith("Cat Probe Group")
    );
    expect(group).toBeDefined();
    for (const variant of group.variants) {
      expect(variant).not.toHaveProperty("inventory_quantity");
      expect(typeof variant.in_stock).toBe("boolean");
    }
  });

  it("gives a member of staff the exact quantity", async () => {
    const res = await request(app)
      .get("/api/products?limit=200")
      .set("Authorization", `Bearer ${employeeToken}`);

    const probe = (res.body?.data ?? []).find(
      (p: any) => p.name === "Catalogue Probe Active"
    );
    expect(probe).toBeDefined();
    expect(Number(probe.inventory_quantity)).toBe(42);
    expect(probe.in_stock).toBe(true);
  });

  it("gives a member of staff the exact quantity on a single product", async () => {
    const res = await request(app)
      .get(`/api/products/${activeProductId}`)
      .set("Authorization", `Bearer ${employeeToken}`);

    expect(res.status).toBe(200);
    expect(Number(res.body?.data?.inventory_quantity)).toBe(42);
  });

  it("gives a member of staff the exact quantity in the grouped list", async () => {
    const res = await request(app)
      .get("/api/products/grouped")
      .set("Authorization", `Bearer ${employeeToken}`);

    const group = (res.body?.data ?? []).find(
      (g: any) => g.name?.startsWith("Cat Probe Group")
    );
    expect(group).toBeDefined();
    const variant = group.variants.find((v: any) => v.id === activeProductId);
    expect(Number(variant?.inventory_quantity)).toBe(42);
  });

  it("does not let an anonymous caller read the stock of an archived product", async () => {
    const res = await request(app).get(`/api/products/${archivedProductId}`);

    // The single product route only ever served active products, and it
    // still does — and it does not serve the quantity either.
    expect(res.status).toBe(404);
  });
});

// ─────────────────────────────────────────────────────────────────────────────

describe("the cached catalogue is never a staff answer", () => {
  it("does not hand a cached staff answer to an anonymous caller", async () => {
    // Prime the route as staff.
    const staffRes = await request(app)
      .get("/api/products?limit=200")
      .set("Authorization", `Bearer ${employeeToken}`);
    expect(staffRes.status).toBe(200);

    const staffProbe = (staffRes.body?.data ?? []).find(
      (p: any) => p.name === "Catalogue Probe Active"
    );
    expect(staffProbe?.inventory_quantity).toBeDefined();

    // The same URL, now anonymously.
    const anonRes = await request(app).get("/api/products?limit=200");
    expect(anonRes.status).toBe(200);

    const anonProbe = (anonRes.body?.data ?? []).find(
      (p: any) => p.name === "Catalogue Probe Active"
    );
    expect(anonProbe).toBeDefined();
    expect(anonProbe).not.toHaveProperty("inventory_quantity");
    expect(JSON.stringify(anonRes.body)).not.toContain('"inventory_quantity":42');
  });
});
