/**
 * backend/tests/unit/order-attribution.test.ts
 * Asella Organic — Order attribution & ownership regression tests
 *
 * Ensures that:
 *  - Sales performance / revenue / recent orders count ONLY the staff member
 *    who created the order (`orders.created_by_staff_id`).
 *  - Changing an order's status, editing its items, or overriding a price
 *    never counts as a sale or delivery for the person who performed the edit,
 *    while still preserving the audit/history records.
 *  - Delivery counts come from `delivery_assignments` / `orders.assigned_to`,
 *    never from `order_status_history.changed_by`.
 */

import { jest, describe, it, expect, beforeEach, afterAll } from "@jest/globals";
import request from "supertest";
import express from "express";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

let currentUser = {
  id: "admin-nahom-id",
  username: "nahom",
  full_name: "Nahom Eshetu",
  role: "admin",
  jti: "test-jti",
};

const mockQuery = jest.fn() as unknown as jest.MockedFunction<(...args: any[]) => Promise<any>>;

jest.unstable_mockModule("../../src/config/db.js", () => ({
  default: {
    query: mockQuery,
    execute: mockQuery,
    getConnection: jest.fn(),
    end: jest.fn(async () => {}),
  },
}));

jest.unstable_mockModule("../../src/middleware/auth.js", () => ({
  authenticate: (req: any, _res: any, next: any) => {
    req.user = currentUser;
    next();
  },
  authorise: (...roles: string[]) => (req: any, res: any, next: any) => {
    if (!req.user) {
      res.status(401).json({ success: false, error: "Unauthorized" });
      return;
    }
    if (roles.length && !roles.includes(req.user.role)) {
      res.status(403).json({ success: false, error: "Forbidden" });
      return;
    }
    next();
  },
  invalidateUserStatusCache: jest.fn(),
  revokeUserSessions: jest.fn(),
}));

const { default: staffRouter } = await import("../../src/routes/staff.js");
const { default: performanceRouter } = await import("../../src/routes/performance.js");

const app = express();
app.use(express.json());
app.use("/api/staff", staffRouter);
app.use("/api/performance", performanceRouter);

function recordedQueries(): Array<{ sql: string; params: unknown[] }> {
  return mockQuery.mock.calls.map(([sql, params]) => ({
    sql: String(sql),
    params: Array.isArray(params) ? params : [],
  }));
}

describe("Order attribution (status edits never transfer or duplicate counts)", () => {
  beforeEach(() => {
    mockQuery.mockReset();
    currentUser = {
      id: "admin-nahom-id",
      username: "nahom",
      full_name: "Nahom Eshetu",
      role: "admin",
      jti: "test-jti",
    };
  });

  afterAll(() => {
    jest.restoreAllMocks();
  });

  it("GET /api/staff/:id/performance attributes sales strictly by created_by_staff_id and excludes status history from delivery", async () => {
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes("FROM staff_users WHERE id = ?")) {
        return [[{
          id: "admin-nahom-id",
          full_name: "Nahom Eshetu",
          username: "nahom",
          role: "admin",
          email: "nahom@test.com",
          phone: null,
          telegram_username: "nahom_tg",
          created_at: "2026-01-01",
        }]];
      }
      if (sql.includes("AS sales") || sql.includes("AS total_orders")) {
        return [[{
          sales: 0,
          total_orders: 0,
          delivered: 0,
          open_orders: 0,
          delivered_value: 0,
          open_value: 0,
          cancelled: 0,
          pending: 0,
          revenue: 0,
          avg_order_value: 0,
          first_order_at: null,
          last_order_at: null,
        }]];
      }
      if (sql.includes("AS total_assigned")) {
        return [[{
          total_assigned: 0,
          delivered: 0,
          cancelled: 0,
          pending: 0,
          revenue: 0,
          with_promised_date: 0,
          on_time: 0,
        }]];
      }
      if (sql.includes("FROM delivery_rejections")) {
        return [[{ rejected: 0 }]];
      }
      return [[]];
    });

    const res = await request(app)
      .get("/api/staff/admin-nahom-id/performance?from=2026-12-01&to=2026-12-31");

    expect(res.status).toBe(200);
    expect(res.body.data.summary.total_orders).toBe(0);
    expect(res.body.data.delivery).toBeNull();

    const queries = recordedQueries();
    const salesQueries = queries.filter((q) =>
      q.sql.includes("FROM orders o") && !q.sql.includes("delivery_assignments")
    );
    expect(salesQueries.length).toBeGreaterThanOrEqual(6);

    for (const q of salesQueries) {
      expect(q.sql).toContain("o.created_by_staff_id = ?");
      expect(q.sql).not.toContain("osh.changed_by");
      expect(q.sql).not.toContain("o.assigned_to");
      expect(q.sql).not.toContain("da.driver_username");
      expect(q.params[0]).toBe("admin-nahom-id");
    }

    const deliveryQuery = queries.find((q) => q.sql.includes("AS total_assigned"));
    expect(deliveryQuery).toBeDefined();
    expect(deliveryQuery!.sql).toContain("FROM delivery_assignments da");
    expect(deliveryQuery!.sql).toContain("o.assigned_to LIKE");
    expect(deliveryQuery!.sql).not.toContain("osh.changed_by");
  });

  it("GET /api/performance/teams attributes sales strictly by created_by_staff_id and excludes status history from delivery", async () => {
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes("FROM staff_users") && sql.includes("WHERE role IN (?)")) {
        return [[{
          id: "emp-red-id",
          full_name: "Red",
          username: "red",
          role: "store_manager",
          active: 1,
          telegram_username: null,
        }]];
      }
      return [[]];
    });

    const res = await request(app)
      .get("/api/performance/teams?from=2026-12-01&to=2026-12-31");

    expect(res.status).toBe(200);
    const queries = recordedQueries();

    const salesAgg = queries.find((q) => q.sql.includes("AS total_orders") && q.sql.includes("GROUP BY sub.staff_id"));
    expect(salesAgg).toBeDefined();
    expect(salesAgg!.sql).toContain("o.created_by_staff_id = su.id");
    expect(salesAgg!.sql).not.toContain("osh.changed_by");
    expect(salesAgg!.sql).not.toContain("o.assigned_to");

    const deliveryAgg = queries.find((q) => q.sql.includes("AS total_assigned") && q.sql.includes("GROUP BY sub.driver_key"));
    expect(deliveryAgg).toBeDefined();
    expect(deliveryAgg!.sql).toContain("FROM delivery_assignments da");
    expect(deliveryAgg!.sql).not.toContain("osh.changed_by");
  });

  it.each([
    ["employee", "emp-red-id", "red"],
    ["store_manager", "mgr-id", "store_mgr"],
    ["call_center", "cc-id", "cc_agent"],
  ])("GET /api/performance/me (%s) never attributes orders via order_status_history.changed_by", async (role, id, username) => {
    currentUser = { id, username, full_name: username, role, jti: "test-jti" };

    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes("FROM staff_users WHERE id = ?")) {
        return [[{ id, full_name: username, username, role, location: "Bole", telegram_username: null }]];
      }
      return [[{}]];
    });

    const res = await request(app)
      .get("/api/performance/me?from=2026-12-01&to=2026-12-31");

    expect(res.status).toBe(200);
    const queries = recordedQueries();
    for (const q of queries) {
      expect(q.sql).not.toContain("osh.changed_by");
    }

    if (role === "employee") {
      const empOrdersQuery = queries.find((q) => q.sql.includes("AS transactions") && q.sql.includes("FROM orders o"));
      expect(empOrdersQuery).toBeDefined();
      expect(empOrdersQuery!.sql).toContain("o.created_by_staff_id = ?");
      expect(empOrdersQuery!.sql).not.toContain("o.assigned_to");
    }
  });

  it("orders.ts never overwrites created_by_staff_id on edits or status updates while still recording history/audit logs", () => {
    const ordersPath = path.resolve(__dirname, "../../src/routes/orders.ts");
    const source = fs.readFileSync(ordersPath, "utf8");

    const updateStatements = source.match(/UPDATE orders\s+SET[\s\S]*?WHERE/gi) ?? [];
    expect(updateStatements.length).toBeGreaterThan(0);
    for (const stmt of updateStatements) {
      expect(stmt.toLowerCase()).not.toContain("created_by_staff_id");
    }

    expect(source).toContain("INSERT INTO order_status_history");
    expect(source).toContain("'ORDER_STATUS_UPDATED'");
    expect(source).toContain("'ORDER_MODIFIED_ITEMS'");
    expect(source).toContain("'ORDER_ITEM_PRICE_OVERRIDE'");
  });
});
