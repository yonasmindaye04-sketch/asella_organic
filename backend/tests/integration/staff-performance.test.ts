/**
 * backend/tests/integration/staff-performance.test.ts
 * Asella Organic — What counts as a sale on the staff dashboard endpoints
 *
 * The leaderboard used to count every order a person had entered and sum every
 * total that was not Cancelled, so Pending and In Transit orders were reported
 * as revenue and the headline figure was never money in hand. It now reports
 * sales split into delivered and still open, leaves cancelled / returned /
 * issue orders out of the sale count entirely, and drops them from the recent
 * order list.
 */

import request from "supertest";
import app from "../../src/app.js";
import pool from "../../src/config/db.js";
import bcrypt from "bcryptjs";
import crypto from "crypto";

let adminToken: string;
const adminId = crypto.randomUUID();
const staffId = crypto.randomUUID();
const callCenterId = crypto.randomUUID();
const PW = ["staff", "perf", "test"].join("-");
const DAY = "2026-08-15";
const orderIds: string[] = [];

/* eslint-disable @typescript-eslint/no-explicit-any */

async function seedOrder(
  opts: { id: string; total: number; status: string; createdBy: string; createdAt: string }
) {
  await pool.query(
    `INSERT INTO orders (id, customer_name, phone, city, location, notes, total, status, source, created_by_staff_id, created_at)
     VALUES (?, 'Sale Test', '+251900000000', 'Addis Ababa', 'Bole', '', ?, ?, 'phone', ?, ?)
     ON DUPLICATE KEY UPDATE total = VALUES(total), status = VALUES(status), created_at = VALUES(created_at)`,
    [opts.id, opts.total, opts.status, opts.createdBy, opts.createdAt]
  );
  orderIds.push(opts.id);
}

beforeAll(async () => {
  const hash = await bcrypt.hash(PW, 10);
  await pool.query(
    `INSERT INTO staff_users (id, username, email, password_hash, full_name, role, active)
     VALUES (?, 'staff_perf_admin', 'staff_perf_admin@test.com', ?, 'Staff Perf Admin', 'admin', true)
     ON DUPLICATE KEY UPDATE password_hash = VALUES(password_hash)`,
    [adminId, hash]
  );
  await pool.query(
    `INSERT INTO staff_users (id, username, email, password_hash, full_name, role, active)
     VALUES (?, 'staff_perf_sales', 'staff_perf_sales@test.com', ?, 'Perf Sales', 'employee', true)
     ON DUPLICATE KEY UPDATE password_hash = VALUES(password_hash)`,
    [staffId, hash]
  );
  await pool.query(
    `INSERT INTO staff_users (id, username, email, password_hash, full_name, role, active)
     VALUES (?, 'staff_perf_cc', 'staff_perf_cc@test.com', ?, 'Perf Call Centre', 'call_center', true)
     ON DUPLICATE KEY UPDATE password_hash = VALUES(password_hash)`,
    [callCenterId, hash]
  );

  const login = await request(app).post("/api/auth/login").send({ email: "staff_perf_admin@test.com", password: PW });
  adminToken = login.body?.data?.token;

  // 100 delivered + 50 still open + 30 never sold = 150 sales worth ETB 15,000.
  await seedOrder({ id: "ORD-PERF-D1", total: 100, status: "Delivered", createdBy: staffId, createdAt: `${DAY} 09:00:00` });
  await seedOrder({ id: "ORD-PERF-D2", total: 100, status: "Delivered", createdBy: staffId, createdAt: `${DAY} 10:00:00` });
  await seedOrder({ id: "ORD-PERF-O1", total: 300, status: "Pending", createdBy: staffId, createdAt: `${DAY} 11:00:00` });
  await seedOrder({ id: "ORD-PERF-O2", total: 300, status: "In Transit", createdBy: staffId, createdAt: `${DAY} 12:00:00` });
  await seedOrder({ id: "ORD-PERF-X1", total: 999, status: "Cancelled", createdBy: staffId, createdAt: `${DAY} 13:00:00` });
  await seedOrder({ id: "ORD-PERF-X2", total: 999, status: "Issue", createdBy: staffId, createdAt: `${DAY} 14:00:00` });
  await seedOrder({ id: "ORD-PERF-X3", total: 999, status: "Returned", createdBy: staffId, createdAt: `${DAY} 15:00:00` });
  // Entered at the counter the day before the window: a call-centre agent's
  // phone orders must not drag them in with it.
  await seedOrder({ id: "ORD-PERF-CC", total: 700, status: "Delivered", createdBy: callCenterId, createdAt: "2026-08-14 09:00:00" });
});

afterAll(async () => {
  if (orderIds.length) {
    const placeholders = orderIds.map(() => "?").join(",");
    await pool.query(`DELETE FROM orders WHERE id IN (${placeholders})`, orderIds).catch(() => {});
  }
  await pool.query(`DELETE FROM refresh_tokens WHERE user_id IN (?, ?, ?)`, [adminId, staffId, callCenterId]).catch(() => {});
  await pool.query(`DELETE FROM audit_log WHERE record_id IN (?, ?, ?)`, [adminId, staffId, callCenterId]).catch(() => {});
  await pool.query(`DELETE FROM staff_users WHERE id IN (?, ?, ?)`, [adminId, staffId, callCenterId]).catch(() => {});
  await pool.end();
});

const get = (path: string) =>
  request(app).get(path).set("Authorization", `Bearer ${adminToken}`);

describe("GET /api/staff — leaderboard metrics", () => {
  it("counts sales only, and reports delivered and open apart", async () => {
    const res = await get(`/api/staff?search=staff_perf_sales&from=${DAY}&to=${DAY}`);
    expect(res.status).toBe(200);

    const row = (res.body.data as any[]).find((s) => s.id === staffId);
    expect(row).toBeDefined();
    // Cancelled / Issue / Returned are not sales.
    expect(Number(row.orders_placed_count)).toBe(4);
    expect(Number(row.orders_delivered_count)).toBe(2);
    expect(Number(row.orders_open_count)).toBe(2);
    // Revenue is the whole sale: delivered and still open together.
    expect(Number(row.revenue_generated)).toBe(800);
  });

  it("shows zeroes, not error values, for a window with no sales", async () => {
    const res = await get("/api/staff?search=staff_perf_sales&from=2026-01-01&to=2026-01-02");
    const row = (res.body.data as any[]).find((s) => s.id === staffId);
    expect(Number(row.orders_placed_count)).toBe(0);
    expect(Number(row.revenue_generated)).toBe(0);
  });
});

describe("GET /api/staff/:id/performance — drill-down", () => {
  it("splits sales into delivered and open value", async () => {
    const res = await get(`/api/staff/${staffId}/performance?from=${DAY}&to=${DAY}`);
    expect(res.status).toBe(200);

    const s = res.body.data.summary;
    expect(s.total_orders).toBe(4);
    expect(s.delivered).toBe(2);
    expect(s.open_orders).toBe(2);
    expect(s.delivered_value).toBe(200);
    expect(s.open_value).toBe(600);
    expect(s.revenue).toBe(800);
    // Every one of their sales is in the window, nothing was extended for them.
    expect(s.window_extended_days).toBe(0);
  });

  it("keeps cancelled, returned and issue orders out of Recent Orders", async () => {
    const res = await get(`/api/staff/${staffId}/performance?from=${DAY}&to=${DAY}`);
    const ids = res.body.data.recent_orders.map((o: any) => o.id);

    expect(ids).toContain("ORD-PERF-D1");
    expect(ids).toContain("ORD-PERF-O2");
    expect(ids).not.toContain("ORD-PERF-X1");
    expect(ids).not.toContain("ORD-PERF-X2");
    expect(ids).not.toContain("ORD-PERF-X3");
  });

  it("names who entered each order, so work on someone else's order is visible", async () => {
    const res = await get(`/api/staff/${staffId}/performance?from=${DAY}&to=${DAY}`);
    const row = res.body.data.recent_orders.find((o: any) => o.id === "ORD-PERF-D1");
    expect(row.entered_by).toBe("Perf Sales");
  });

  it("extends the window by two days for a call-centre agent only", async () => {
    const cc = await get(`/api/staff/${callCenterId}/performance?from=${DAY}&to=${DAY}`);
    expect(cc.body.data.summary.window_extended_days).toBe(2);
    // The counter order from the day before is included, and says so.
    expect(cc.body.data.recent_orders.map((o: any) => o.id)).toContain("ORD-PERF-CC");

    const sales = await get(`/api/staff/${staffId}/performance?from=${DAY}&to=${DAY}`);
    expect(sales.body.data.recent_orders.map((o: any) => o.id)).not.toContain("ORD-PERF-CC");
  });
});
