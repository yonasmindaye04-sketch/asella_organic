/**
 * backend/tests/integration/referrals.test.ts
 * Asella Organic — Referral / Affiliate Route Tests
 */

import request from "supertest";
import app from "../../src/app.js";
import pool from "../../src/config/db.js";
import bcrypt from "bcryptjs";
import crypto from "crypto";
import { generateSecret, generateSync } from "otplib";

let adminToken: string;
let employeeToken: string;
const adminId    = crypto.randomUUID();
const employeeId = crypto.randomUUID();
const staffForAffiliateId = crypto.randomUUID();

// A real TOTP secret so require2FA can be exercised without mocking otplib.
//
// Generated rather than hardcoded. The previous literal, "JBSWY3DPEHPK3PXP",
// is 10 bytes, and otplib v13 enforces a 16-byte (128-bit) minimum — both
// generateSync and verifySync reject it with "Secret must be at least 16
// bytes". generateSecret() produces one that satisfies the same check
// middleware/2fa.ts applies in production, so a secret that works here is a
// secret the real 2FA path would accept.
const TWO_FA_SECRET = generateSecret();
/**
 * A TOTP code for the current time step.
 *
 * The code is produced on demand rather than once in beforeAll: a TOTP
 * code belongs to a 30 second step, and a code generated at the start of
 * a slow run stops being accepted once the run crosses the boundary into
 * the next step - which showed up as a 401 where the route should have
 * answered 200.
 */
function currentTwoFa(): string {
  return generateSync({ secret: TWO_FA_SECRET });
}

// Track created entities for cleanup
let createdAffiliateId: string;
let createdConfigId: string;
let createdCommissionId: string;

beforeAll(async () => {
  const hash = await bcrypt.hash("RefTest123!", 10);

  // Admin
  await pool.query(
    `INSERT INTO staff_users (id, username, email, password_hash, full_name, role, active)
     VALUES (?, 'ref_admin', 'ref_admin@test.com', ?, 'Ref Admin', 'admin', true)
     ON DUPLICATE KEY UPDATE password_hash = VALUES(password_hash)`,
    [adminId, hash]
  );

  // Employee (lower perms)
  await pool.query(
    `INSERT INTO staff_users (id, username, email, password_hash, full_name, role, active)
     VALUES (?, 'ref_employee', 'ref_emp@test.com', ?, 'Ref Employee', 'employee', true)
     ON DUPLICATE KEY UPDATE password_hash = VALUES(password_hash)`,
    [employeeId, hash]
  );

  // Staff member to convert to affiliate
  await pool.query(
    `INSERT INTO staff_users (id, username, email, password_hash, full_name, role, active)
     VALUES (?, 'ref_staff_aff', 'ref_staff_aff@test.com', ?, 'Staff Affiliate', 'employee', true)
     ON DUPLICATE KEY UPDATE password_hash = VALUES(password_hash)`,
    [staffForAffiliateId, hash]
  );

  // Enable 2FA on the admin so the guard-protected routes can be tested.
  await pool.query(
    `UPDATE staff_users
     SET two_factor_secret = ?, two_factor_enabled = TRUE
     WHERE id = ?`,
    [TWO_FA_SECRET, adminId]
  );
  // otplib v13's functional API returns the 6-digit token as a plain string;
  // there is no .token property. tests/unit/2fa.test.ts already does this.

  const [adminRes, empRes] = await Promise.all([
    request(app).post("/api/auth/login").send({ email: "ref_admin@test.com", password: "RefTest123!" }),
    request(app).post("/api/auth/login").send({ email: "ref_emp@test.com", password: "RefTest123!" }),
  ]);
  adminToken    = adminRes.body.data.token;
  employeeToken = empRes.body.data.token;
});

afterAll(async () => {
  // Cleanup in safe order
  if (createdCommissionId) {
    await pool.query(`DELETE FROM referral_commissions WHERE id = ?`, [createdCommissionId]).catch(() => {});
    await pool.query(`DELETE FROM orders WHERE id LIKE 'ORD-REF-%'`).catch(() => {});
    await pool.query(`DELETE FROM referral_commissions WHERE order_id LIKE 'ORD-REF-%'`).catch(() => {});
  }
  if (createdAffiliateId) {
    await pool.query(`DELETE FROM affiliate_profiles WHERE id = ?`, [createdAffiliateId]).catch(() => {});
  }
  // Clean up any affiliates created by staff_id
  await pool.query(`DELETE FROM affiliate_profiles WHERE user_id = ?`, [staffForAffiliateId]).catch(() => {});
  // Clean up any test configs
  await pool.query(`DELETE FROM referral_configs WHERE commission_value = 99.99`).catch(() => {});
  await pool.query(`DELETE FROM staff_users WHERE id IN (?, ?, ?)`, [adminId, employeeId, staffForAffiliateId]).catch(() => {});
  await pool.end();
});

// ── Config ─────────────────────────────────────────────────────────────────

describe("GET /api/referrals/config", () => {
  it("returns 401 without auth", async () => {
    const res = await request(app).get("/api/referrals/config");
    expect(res.status).toBe(401);
  });

  it("returns 403 for non-admin", async () => {
    const res = await request(app)
      .get("/api/referrals/config")
      .set("Authorization", `Bearer ${employeeToken}`);
    expect(res.status).toBe(403);
  });

  it("returns current config for admin", async () => {
    const res = await request(app)
      .get("/api/referrals/config")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });
});

describe("POST /api/referrals/config", () => {
  it("creates a new config", async () => {
    const res = await request(app)
      .post("/api/referrals/config")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        commission_type: "percentage",
        commission_value: 99.99,
        min_order_amount: 100,
      });
    expect(res.status).toBe(201);
    expect(res.body.data.commission_type).toBe("percentage");
    expect(Number(res.body.data.commission_value)).toBe(99.99);
    createdConfigId = res.body.data.id;
  });

  it("rejects invalid commission_type", async () => {
    const res = await request(app)
      .post("/api/referrals/config")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        commission_type: "invalid",
        commission_value: 10,
      });
    expect(res.status).toBe(422);
  });
});

describe("GET /api/referrals/config/history", () => {
  it("returns config history", async () => {
    const res = await request(app)
      .get("/api/referrals/config/history")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.data)).toBe(true);
  });
});

// ── Affiliates ─────────────────────────────────────────────────────────────

describe("POST /api/referrals/affiliates", () => {
  it("creates an external affiliate", async () => {
    const res = await request(app)
      .post("/api/referrals/affiliates")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        full_name: "External Test Affiliate",
        email: "ext_aff@test.com",
        phone: "+251900000099",
      });
    expect(res.status).toBe(201);
    expect(res.body.data.type).toBe("external");
    expect(res.body.data.referral_code).toBeDefined();
    createdAffiliateId = res.body.data.id;
  });

  it("creates a staff-based affiliate", async () => {
    const res = await request(app)
      .post("/api/referrals/affiliates")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ staff_id: staffForAffiliateId });
    expect(res.status).toBe(201);
    expect(res.body.data.type).toBe("staff");
  });

  it("rejects duplicate staff affiliate", async () => {
    const res = await request(app)
      .post("/api/referrals/affiliates")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ staff_id: staffForAffiliateId });
    expect(res.status).toBe(409);
  });

  it("rejects when neither staff_id nor full_name provided", async () => {
    const res = await request(app)
      .post("/api/referrals/affiliates")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ email: "no_name@test.com" });
    expect(res.status).toBe(422);
  });

  it("rejects non-existent staff_id", async () => {
    const res = await request(app)
      .post("/api/referrals/affiliates")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ staff_id: crypto.randomUUID() });
    expect(res.status).toBe(404);
  });
});

describe("GET /api/referrals/affiliates", () => {
  it("returns all affiliates", async () => {
    const res = await request(app)
      .get("/api/referrals/affiliates")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.data)).toBe(true);
    expect(res.body.data.length).toBeGreaterThanOrEqual(1);
  });

  it("filters by active status", async () => {
    const res = await request(app)
      .get("/api/referrals/affiliates?active=true")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    res.body.data.forEach((a: any) => {
      expect(a.is_active).toBe(1); // MySQL true
    });
  });
});

describe("GET /api/referrals/affiliates/:id", () => {
  it("returns affiliate details", async () => {
    if (!createdAffiliateId) return;
    const res = await request(app)
      .get(`/api/referrals/affiliates/${createdAffiliateId}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    expect(res.body.data.id).toBe(createdAffiliateId);
    expect(res.body.data.recent_customers).toBeDefined();
  });

  it("returns 404 for non-existent", async () => {
    const res = await request(app)
      .get(`/api/referrals/affiliates/${crypto.randomUUID()}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(res.status).toBe(404);
  });
});

describe("PATCH /api/referrals/affiliates/:id", () => {
  it("updates affiliate full_name", async () => {
    if (!createdAffiliateId) return;
    const res = await request(app)
      .patch(`/api/referrals/affiliates/${createdAffiliateId}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ full_name: "Updated Test Affiliate" });
    expect(res.status).toBe(200);
  });

  it("deactivates an affiliate", async () => {
    if (!createdAffiliateId) return;
    const res = await request(app)
      .patch(`/api/referrals/affiliates/${createdAffiliateId}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ is_active: false });
    expect(res.status).toBe(200);
  });

  it("rejects a malformed affiliate id with 404, not 400", async () => {
    // Same contract as the staff route, and for the same documented reason
    // (entityIdParam in src/lib/ids.ts): a malformed id is answered 404 so
    // junk never reaches a query and cannot be distinguished from an absent
    // record.
    const res = await request(app)
      .patch("/api/referrals/affiliates/not-a-uuid")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ full_name: "test" });
    expect(res.status).toBe(404);
  });

  it("returns 404 for non-existent affiliate", async () => {
    const res = await request(app)
      .patch(`/api/referrals/affiliates/${crypto.randomUUID()}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ full_name: "test" });
    expect(res.status).toBe(404);
  });
});

// ── Commissions ────────────────────────────────────────────────────────────

describe("GET /api/referrals/commissions", () => {
  it("returns commissions list", async () => {
    const res = await request(app)
      .get("/api/referrals/commissions")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.data)).toBe(true);
  });
});

describe("GET /api/referrals/affiliates/:id/commissions", () => {
  it("returns commissions for a specific affiliate", async () => {
    if (!createdAffiliateId) return;
    const res = await request(app)
      .get(`/api/referrals/affiliates/${createdAffiliateId}/commissions`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.data)).toBe(true);
  });
});

describe("PATCH /api/referrals/commissions/:id/pay", () => {
  beforeAll(async () => {
    if (!createdAffiliateId) return;
    // The order must be 'Delivered' — paying is refused for any other status,
    // so that a cancelled order can never be paid out.
    await pool.query(
      `INSERT INTO orders (id, customer_name, phone, city, total, status, source)
       VALUES ('ORD-REF-TEST', 'Ref Test', '123', 'City', 500, 'Delivered', 'other')
       ON DUPLICATE KEY UPDATE customer_name = 'Ref Test', status = 'Delivered'`
    );
    createdCommissionId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO referral_commissions (id, affiliate_id, order_id, commission_amount, commission_type, commission_value, order_total, status)
       VALUES (?, ?, 'ORD-REF-TEST', 50, 'percentage', 10, 500, 'pending')`,
      [createdCommissionId, createdAffiliateId]
    );
  });

  it("requires 2FA", async () => {
    if (!createdCommissionId) return;
    const res = await request(app)
      .patch(`/api/referrals/commissions/${createdCommissionId}/pay`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(res.status).toBe(401);
    expect(res.body.error).toMatch(/2FA/i);
  });

  it("marks commission as paid and books an expense", async () => {
    if (!createdCommissionId) return;
    const res = await request(app)
      .patch(`/api/referrals/commissions/${createdCommissionId}/pay`)
      .set("Authorization", `Bearer ${adminToken}`)
      .set("x-2fa-token", currentTwoFa());
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe("paid");
    expect(res.body.data.paid_at).toBeDefined();
    expect(res.body.data.net_payout).toBe(50);

    // The payout must exist in expenses so it deducts from revenue.
    const [expenses] = await pool.query(
      `SELECT amount FROM expenses
       WHERE category = 'affiliate_payout' AND notes LIKE ?`,
      [`%${createdCommissionId}%`]
    ) as [any[], any];
    expect(Number(expenses[0].amount)).toBe(50);
  });

  it("rejects double-pay", async () => {
    if (!createdCommissionId) return;
    const res = await request(app)
      .patch(`/api/referrals/commissions/${createdCommissionId}/pay`)
      .set("Authorization", `Bearer ${adminToken}`)
      .set("x-2fa-token", currentTwoFa());
    expect(res.status).toBe(409);
  });

  it("returns 404 for non-existent commission", async () => {
    const res = await request(app)
      .patch(`/api/referrals/commissions/${crypto.randomUUID()}/pay`)
      .set("Authorization", `Bearer ${adminToken}`)
      .set("x-2fa-token", currentTwoFa());
    expect(res.status).toBe(404);
  });

  it("refuses to pay a commission whose order was cancelled", async () => {
    const orderId   = "ORD-REF-CANCELLED";
    const commissionId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO orders (id, customer_name, phone, city, total, status, source)
       VALUES (?, 'Ref Test', '124', 'City', 500, 'Cancelled', 'other')
       ON DUPLICATE KEY UPDATE status = 'Cancelled'`,
      [orderId]
    );
    await pool.query(
      `INSERT INTO referral_commissions (id, affiliate_id, order_id, commission_amount, commission_type, commission_value, order_total, status)
       VALUES (?, ?, ?, 50, 'percentage', 10, 500, 'pending')`,
      [commissionId, createdAffiliateId, orderId]
    );

    const res = await request(app)
      .patch(`/api/referrals/commissions/${commissionId}/pay`)
      .set("Authorization", `Bearer ${adminToken}`)
      .set("x-2fa-token", currentTwoFa());

    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/not "Delivered"/);

    await pool.query(`DELETE FROM referral_commissions WHERE id = ?`, [commissionId]);
    await pool.query(`DELETE FROM orders WHERE id = ?`, [orderId]);
  });

  it("refuses to pay a reversed commission", async () => {
    // Its own order id. 021_affiliate_hardening.sql:128 adds
    // UNIQUE INDEX uq_commission_order_affiliate, so a second commission for
    // the same (order_id, affiliate_id) is rejected by the database — which is
    // the guard doing its job, not a defect. Sharing the literal
    // 'ORD-REF-TEST' with another test in this file collided with it.
    // referral_commissions.order_id is VARCHAR(50), so the prefix has to stay
    // short enough to leave room for the 36-character UUID.
    const orderId = `ORD-REF-REV-${crypto.randomUUID()}`;
    const commissionId = crypto.randomUUID();
    // referral_commissions.order_id references orders(id), so the order has to
    // exist before the commission row can point at it.
    await pool.query(
      `INSERT INTO orders (id, customer_name, phone, city, total, status, source)
       VALUES (?, 'Ref Test', '125', 'City', 500, 'Delivered', 'other')`,
      [orderId]
    );
    await pool.query(
      `INSERT INTO referral_commissions
         (id, affiliate_id, order_id, commission_amount, commission_type,
          commission_value, order_total, status)
       VALUES (?, ?, ?, 25, 'percentage', 10, 250, 'reversed')`,
      [commissionId, createdAffiliateId, orderId]
    );

    const res = await request(app)
      .patch(`/api/referrals/commissions/${commissionId}/pay`)
      .set("Authorization", `Bearer ${adminToken}`)
      .set("x-2fa-token", currentTwoFa());

    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/reversed/i);

    await pool.query(`DELETE FROM referral_commissions WHERE id = ?`, [commissionId]);
    await pool.query(`DELETE FROM orders WHERE id = ?`, [orderId]);

    await pool.query(`DELETE FROM referral_commissions WHERE id = ?`, [commissionId]);
  });
});

// ── Stats ──────────────────────────────────────────────────────────────────

describe("GET /api/referrals/stats", () => {
  it("returns aggregate stats", async () => {
    const res = await request(app)
      .get("/api/referrals/stats")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveProperty("total_affiliates");
    expect(res.body.data).toHaveProperty("active_affiliates");
    expect(res.body.data).toHaveProperty("total_commissions_generated");
    expect(res.body.data).toHaveProperty("total_paid");
    expect(res.body.data).toHaveProperty("total_pending");
  });
});
