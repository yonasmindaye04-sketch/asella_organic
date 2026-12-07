/**
 * src/routes/staff.ts
 * Asella Organic — Staff Management + 2FA Routes (MySQL)
 *
 * GET    /api/staff              List staff (paginated, filterable)
 * GET    /api/staff/:id          Single staff member
 * POST   /api/staff              Create staff (admin)
 * PATCH  /api/staff/:id          Update staff (admin)
 * DELETE /api/staff/:id          Soft-delete (admin + 2FA)
 * PATCH  /api/staff/:id/password Reset password (admin + 2FA)
 *
 * POST   /api/staff/2fa/setup    Generate TOTP secret + QR code (caller)
 * POST   /api/staff/2fa/verify   Confirm code → enable 2FA (caller)
 * DELETE /api/staff/2fa/disable  Disable 2FA (caller, requires valid token)
 */

import { Router, Request, Response } from "express";
import bcrypt         from "bcryptjs";
import crypto         from "crypto";
import { generateSecret, generateURI } from "otplib";
import { decryptSecret, encryptSecret, TwoFaKeyConfigError } from "../lib/secretBox.js";
import { verifyTotp } from "../lib/totp.js";
import qrcode         from "qrcode";
import pool           from "../config/db.js";
import { authenticate, authorise, invalidateUserStatusCache, revokeUserSessions } from "../middleware/auth.js";
import { require2FA }  from "../middleware/2fa.js";
import { createLogger } from "../lib/logger.js";
import { entityIdParam } from "../lib/ids.js";

const router = Router();

const BCRYPT_ROUNDS = 12;

const VALID_ROLES = ["admin", "manager", "employee", "affiliate", "delivery", "vendor", "driver", "call_center", "store_manager", "tech_support"] as const;
type StaffRole    = typeof VALID_ROLES[number];
const isValidRole = (r: unknown): r is StaffRole => VALID_ROLES.includes(r as StaffRole);

// ── What counts as a sale ───────────────────────────────────────────────────
//
// An order that was cancelled, returned or raised as an issue never became a
// sale, so its value is not revenue and it is not part of anyone's order
// count. Every other status — Pending, Confirmed, Packed, In Transit,
// Processing, Delivered — is a live order: it is revenue the business holds
// until someone cancels it. They are counted together as sales and split out
// separately below, so an open order can never hide inside the delivered
// figure (it used to: the list counted every order and summed every total that
// was not Cancelled, so Pending and In Transit read as revenue).
const NOT_A_SALE_STATUS = "'Cancelled','CANCELLED','Issue','Returned'";
const SALE_WHERE        = `status NOT IN (${NOT_A_SALE_STATUS})`;
// Same rule with the `o` alias used by every query below.
const SALE_WHERE_O      = `o.status NOT IN (${NOT_A_SALE_STATUS})`;

// ── The drill-down window ───────────────────────────────────────────────────
//
// A sale belongs to whoever entered it, so the window is normally the one the
// admin picked. The exception is a call-centre agent: the business expects the
// orders a caller booked, and those arrive a line — or a duplicate — at a time,
// often a day or two after the call. Such an agent therefore also sees orders
// from the two days before the window, and the query says so out loud
// (`extended_window`) rather than quietly widening everyone's figures. Sales
// made on the phone are attributed by Telegram handle; orders entered at the
// counter are counted inside the window only, because they are not phone work.
function drillWindow(alias: string, dp: unknown[]): {
  sql:         string;
  extends:     boolean;
  extraParams: unknown[];
  staffJoins:  string;
} {
  if (dp.length !== 2) return { sql: "", extends: false, extraParams: [], staffJoins: "" };

  // `@{staffJoins}` is replaced below: only the caller, which has read the
  // staff row, knows whether this person is a call-centre agent.
  return {
    sql: ` AND ( ( ${alias}.created_at BETWEEN ? AND ? )
             OR ( @{staffJoins} AND ${alias}.created_at >= DATE_SUB(?, INTERVAL 2 DAY) ) )`,
    // Whether this person actually gets the extra days is only known once the
    // staff row is read, so the caller fills `extends` from the role.
    extends:     false,
    extraParams: [dp[1]],
    staffJoins:  "",
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/staff  — paginated list
// ─────────────────────────────────────────────────────────────────────────────
router.get(
  "/",
  authenticate,
  authorise("admin", "manager", "tech_support"),
  async (req: Request, res: Response): Promise<void> => {
    const log = createLogger(req);
    try {
      const { role, search, page = "1", limit = "50", from, to } = req.query as Record<string, string>;
      const pageNum  = Math.max(1, parseInt(page, 10));
      const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10)));
      const offset   = (pageNum - 1) * limitNum;

      const conditions: string[] = ["deleted_at IS NULL"];
      const params:     unknown[] = [];

      if (role && isValidRole(role)) {
        conditions.push("role = ?");
        params.push(role);
      }
      if (search) {
        conditions.push("(full_name LIKE ? OR username LIKE ? OR email LIKE ?)");
        params.push(`%${search}%`, `%${search}%`, `%${search}%`);
      }

      const where = `WHERE ${conditions.join(" AND ")}`;
      
      // The window, applied to each order sub-query below.
      let dateFilterStr = "";
      const dateParams: unknown[] = [];
      if (from && to) {
        dateFilterStr = " AND created_at BETWEEN ? AND ?";
        dateParams.push(`${from} 00:00:00`, `${to} 23:59:59`);
      }
      const saleWhere     = `${SALE_WHERE}${dateFilterStr}`;
      const deliveredWhere = `status = 'Delivered'${dateFilterStr}`;
      const openWhere      = `${SALE_WHERE} AND status <> 'Delivered'${dateFilterStr}`;

      const [countRows] = await pool.query(
        `SELECT COUNT(*) AS total FROM staff_users ${where}`,
        params
      ) as [any[], any];
      const total = parseInt(countRows[0]?.total ?? "0", 10);

      const [rows] = await pool.query(
        `SELECT id, username, full_name, role, email, phone, location, telegram_username, active,
                two_factor_enabled, created_at, updated_at,
                (SELECT COUNT(*) FROM orders WHERE created_by_staff_id = staff_users.id AND ${saleWhere})      AS orders_placed_count,
                (SELECT COUNT(*) FROM orders WHERE created_by_staff_id = staff_users.id AND ${deliveredWhere}) AS orders_delivered_count,
                (SELECT COUNT(*) FROM orders WHERE created_by_staff_id = staff_users.id AND ${openWhere})      AS orders_open_count,
                (SELECT COALESCE(SUM(total),0) FROM orders WHERE created_by_staff_id = staff_users.id AND ${saleWhere}) AS revenue_generated
         FROM staff_users ${where}
         ORDER BY created_at DESC
         LIMIT ? OFFSET ?`,
        [...dateParams, ...dateParams, ...dateParams, ...dateParams, ...params, limitNum, offset]
      ) as [any[], any];

      log.info("Staff listed", { page: pageNum, limit: limitNum, total });
      res.json({
        success: true,
        data:    rows,
        meta:    { total, page: pageNum, limit: limitNum, pages: Math.ceil(total / limitNum) },
      });
    } catch (err) {
      log.error("Failed to list staff", err);
      res.status(500).json({ success: false, error: "Internal server error" });
    }
  }
);

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/staff/:id/performance  — full analytics for one employee
// ─────────────────────────────────────────────────────────────────────────────
router.get(
  "/:id/performance",
  authenticate,
  authorise("admin", "manager", "tech_support"),
  async (req: Request, res: Response): Promise<void> => {
    const log = createLogger(req);
    try {
      const staffId = entityIdParam(req.params.id);
      if (!staffId) {
        res.status(400).json({ success: false, error: "Invalid staff ID" });
        return;
      }

      const { from, to } = req.query as Record<string, string | undefined>;

      // The window the admin picked; drillWindow() turns it into SQL below.
      const dp: unknown[] = [];
      if (from && to) {
        dp.push(`${from} 00:00:00`, `${to} 23:59:59`);
      }

      // ── 1. Staff info ────────────────────────────────────────────
      const [staffRows] = await pool.query(
        `SELECT id, full_name, username, role, email, phone, telegram_username, created_at
         FROM staff_users WHERE id = ? AND deleted_at IS NULL`,
        [staffId]
      ) as [any[], any];
      if (!staffRows[0]) {
        res.status(404).json({ success: false, error: "Staff member not found" });
        return;
      }

      const staffUser = staffRows[0];
      const staffUsername = staffUser.username;
      const staffTg = staffUser.telegram_username ?? "";

      // The drill-down window (see drillWindow) and the parameters that go with
      // it. The staff row is joined as `su` by every query below, both to
      // recognise a call-centre agent and to name whoever entered an order.
      const drill        = drillWindow("o", dp);
      drill.extends      = staffUser.role === "call_center";
      drill.staffJoins   = drill.extends
        ? "su.role = 'call_center'"
        : `( su.role <> 'call_center' OR su.role IS NULL )`;
      drill.sql          = drill.sql.replace("@{staffJoins}", drill.staffJoins);
      const drillParams  = [...dp, ...drill.extraParams];
      const notASale     = dp.length ? ` AND (${SALE_WHERE_O})` : "";

      // Order attribution condition for this staff member across:
      //  1. created_by_staff_id (direct creator)
      //  2. assigned_to matching username or telegram handle
      //  3. order_status_history changed_by matching username or telegram handle
      //  4. delivery_assignments driver_username matching username or telegram handle
      const staffMatchClause = `(
        o.created_by_staff_id = ?
        OR o.assigned_to LIKE CONCAT('%', ?, '%')
        OR (? != '' AND o.assigned_to LIKE CONCAT('%', ?, '%'))
        OR EXISTS (
          SELECT 1 FROM order_status_history osh
          WHERE osh.order_id = o.id
            AND (
              osh.changed_by = ?
              OR (? != '' AND LOWER(osh.changed_by) = LOWER(?))
            )
        )
        OR EXISTS (
          SELECT 1 FROM delivery_assignments da
          WHERE da.order_id = o.id
            AND (
              da.driver_username = ?
              OR (? != '' AND LOWER(da.driver_username) = LOWER(?))
            )
        )
      )`;
      const staffMatchArgs: unknown[] = [
        staffId,
        staffUsername,
        staffTg, staffTg,
        staffUsername,
        staffTg, staffTg,
        staffUsername,
        staffTg, staffTg,
      ];

      // ── 2. Summary KPIs ──────────────────────────────────────────
      // Sales, split into delivered and still open so an open order is never
      // read as money already earned. Cancelled, returned and issue orders are
      // not sales at all, so they neither count nor add value.
      const [summaryRows] = await pool.query(
        `SELECT
           COUNT(*)                                                         AS sales,
           SUM(o.status = 'Delivered')                                      AS delivered,
           SUM(o.status <> 'Delivered')                                     AS open_orders,
           COALESCE(SUM(CASE WHEN o.status = 'Delivered' THEN o.total ELSE 0 END),0) AS delivered_value,
           COALESCE(SUM(CASE WHEN o.status <> 'Delivered' THEN o.total ELSE 0 END),0) AS open_value,
           COALESCE(SUM(o.total),0)                                         AS revenue,
           COALESCE(AVG(o.total),0)                                         AS avg_order_value,
           MIN(o.created_at)                                                AS first_order_at,
           MAX(o.created_at)                                                AS last_order_at
         FROM orders o
         JOIN staff_users su ON su.id = ?
         WHERE o.deleted_at IS NULL AND (${SALE_WHERE_O})${notASale} AND ${staffMatchClause}${drill.sql}`,
        [staffId, ...staffMatchArgs, ...drillParams]
      ) as [any[], any];
      const s = summaryRows[0] || {};
      const totalOrders   = Number(s.sales          || 0);
      const delivered     = Number(s.delivered      || 0);
      const openOrders    = Number(s.open_orders    || 0);
      const revenue       = Number(s.revenue        || 0);
      const avgOrderValue = Number(s.avg_order_value || 0);

      // Deliveries, counted on their own: they can belong to orders this
      // person never entered (a driver is matched through the assignment), so
      // they are not a slice of the sales above.
      const [deliveryOnlyRows] = await pool.query(
        `SELECT COUNT(*) AS delivered
         FROM orders o
         JOIN staff_users su ON su.id = ?
         WHERE o.deleted_at IS NULL AND o.status = 'Delivered'
           AND ${staffMatchClause}${drill.sql}`,
        [staffId, ...staffMatchArgs, ...drillParams]
      ) as [any[], any];
      const deliveredOverall = Number(deliveryOnlyRows[0]?.delivered || 0);

      const deliveredValue = Number(s.delivered_value || 0);
      const openValue      = Number(s.open_value      || 0);

      // How many of every order this person touched were cancelled, returned
      // or raised as an issue. Reported as a rate, never as lost revenue: the
      // order was not theirs to lose.
      const [problemRows] = await pool.query(
        `SELECT COUNT(*) AS problems
         FROM orders o
         JOIN staff_users su ON su.id = ?
         WHERE o.deleted_at IS NULL AND NOT (${SALE_WHERE_O})
           AND ${staffMatchClause}${drill.sql}`,
        [staffId, ...staffMatchArgs, ...drillParams]
      ) as [any[], any];
      const problems = Number(problemRows[0]?.problems || 0);

      // days between first and last order (or 1 minimum)
      const daySpan = s.first_order_at && s.last_order_at
        ? Math.max(1, Math.ceil((new Date(s.last_order_at).getTime() - new Date(s.first_order_at).getTime()) / 86_400_000) + 1)
        : 1;
      const ordersPerDay      = totalOrders   / daySpan;
      const deliveryRate      = totalOrders > 0 ? (delivered / totalOrders) * 100 : 0;
      // Over every order the person touched, not just the ones they sold.
      const cancellationRate  = deliveredOverall + problems > 0
        ? (problems / (deliveredOverall + problems)) * 100
        : 0;

      // ── 3. Revenue over time (daily) ─────────────────────────────
      // Sales only, split into delivered and still open so an open order is
      // never drawn as money already earned.
      const [revenueRows] = await pool.query(
        `SELECT DATE(o.created_at) AS date,
                COUNT(*)                          AS orders,
                COALESCE(SUM(o.total),0)          AS revenue,
                COALESCE(SUM(CASE WHEN o.status <> 'Delivered' THEN o.total ELSE 0 END),0) AS open_revenue
         FROM orders o
         JOIN staff_users su ON su.id = ?
         WHERE o.deleted_at IS NULL AND (${SALE_WHERE_O})${notASale} AND ${staffMatchClause}${drill.sql}
         GROUP BY DATE(o.created_at)
         ORDER BY date ASC`,
        [staffId, ...staffMatchArgs, ...drillParams]
      ) as [any[], any];

      // ── 4. By channel / source ───────────────────────────────────
      const [channelRows] = await pool.query(
        `SELECT o.source,
                COUNT(*)                 AS orders,
                COALESCE(SUM(o.total),0) AS revenue
         FROM orders o
         JOIN staff_users su ON su.id = ?
         WHERE o.deleted_at IS NULL AND (${SALE_WHERE_O})${notASale} AND ${staffMatchClause}${drill.sql}
         GROUP BY o.source
         ORDER BY revenue DESC`,
        [staffId, ...staffMatchArgs, ...drillParams]
      ) as [any[], any];

      // ── 5. Top products ──────────────────────────────────────────
      const [productRows] = await pool.query(
        `SELECT oi.item_name,
                oi.package_size,
                SUM(oi.quantity)                  AS qty,
                SUM(oi.quantity * oi.unit_price)  AS revenue,
                COUNT(DISTINCT o.id)              AS order_count
         FROM order_items oi
         JOIN orders o ON o.id = oi.order_id
         JOIN staff_users su ON su.id = ?
         WHERE o.deleted_at IS NULL AND (${SALE_WHERE_O})${notASale}
           AND ${staffMatchClause}${drill.sql}
         GROUP BY oi.item_name, oi.package_size
         ORDER BY revenue DESC
         LIMIT 10`,
        [staffId, ...staffMatchArgs, ...drillParams]
      ) as [any[], any];

      // ── 6. By city ───────────────────────────────────────────────
      const [cityRows] = await pool.query(
        `SELECT o.city,
                COUNT(*)                 AS orders,
                COALESCE(SUM(o.total),0) AS revenue
         FROM orders o
         JOIN staff_users su ON su.id = ?
         WHERE o.deleted_at IS NULL AND (${SALE_WHERE_O})${notASale} AND ${staffMatchClause}${drill.sql}
         GROUP BY o.city
         ORDER BY revenue DESC`,
        [staffId, ...staffMatchArgs, ...drillParams]
      ) as [any[], any];

      // ── 7. Peak hours ─────────────────────────────────────────────
      const [hourRows] = await pool.query(
        `SELECT HOUR(o.created_at) AS hour, COUNT(*) AS orders
         FROM orders o
         JOIN staff_users su ON su.id = ?
         WHERE o.deleted_at IS NULL AND (${SALE_WHERE_O})${notASale} AND ${staffMatchClause}${drill.sql}
         GROUP BY HOUR(o.created_at)
         ORDER BY hour ASC`,
        [staffId, ...staffMatchArgs, ...drillParams]
      ) as [any[], any];

      // ── 8. Recent orders ─────────────────────────────────────────
      // Cancelled, returned and issue orders are left out on purpose: this
      // list is shown as someone's work, and an order they only touched after
      // it went wrong is not their sale. `entered_by` names whoever created
      // the order, so a delivery or a status change by this person is not
      // mistaken for their own sale.
      const [recentRows] = await pool.query(
        `SELECT o.id, o.customer_name, o.city, o.source, o.total, o.status, o.created_at,
                COALESCE(entered.full_name, entered.username) AS entered_by
         FROM orders o
         JOIN staff_users su ON su.id = ?
         LEFT JOIN staff_users entered ON entered.id = o.created_by_staff_id
         WHERE o.deleted_at IS NULL AND (${SALE_WHERE_O})${notASale}
           AND ${staffMatchClause}${drill.sql}
         ORDER BY o.created_at DESC
         LIMIT 15`,
        [staffId, ...staffMatchArgs, ...drillParams]
      ) as [any[], any];

      // ── 9. Delivery workload (drivers only) ──────────────────────────
      // Sourced from delivery_assignments (Telegram bot claims) as well as
      // order_status_history & assigned_to for delivery staff (e.g. Twedros).
      let delivery: Record<string, number> | null = null;
      if (staffUser.role === 'delivery' || staffUser.role === 'driver' || staffUser.telegram_username) {
        const tgUsername = staffUser.telegram_username ?? "";
        const uName = staffUser.username;
        const fromDate = `${from ?? "1970-01-01"} 00:00:00`;
        const toDate = `${to ?? "2999-12-31"} 23:59:59`;

        const [deliveryRows] = await pool.query(
          `SELECT
             COUNT(sub.order_id)                                             AS total_assigned,
             COALESCE(SUM(sub.status = 'Delivered'), 0)                      AS delivered,
             COALESCE(SUM(sub.status IN ('Cancelled','CANCELLED')), 0)        AS cancelled,
             COALESCE(SUM(sub.status NOT IN ('Delivered','Cancelled','CANCELLED')), 0) AS pending,
             COALESCE(SUM(CASE WHEN sub.status NOT IN ('Cancelled','CANCELLED','Issue','Returned')
                               THEN sub.total ELSE 0 END), 0)                AS revenue,
             COALESCE(SUM(CASE WHEN sub.status NOT IN ('Cancelled','CANCELLED','Issue','Returned')
                               AND sub.status <> 'Delivered'
                               THEN sub.total ELSE 0 END), 0)                AS open_revenue,
             COALESCE(SUM(CASE WHEN sub.status = 'Delivered'
                                AND sub.delivered_at IS NOT NULL
                                AND sub.delivery_date IS NOT NULL
                               THEN 1 ELSE 0 END), 0)                        AS with_promised_date,
             COALESCE(SUM(CASE WHEN sub.status = 'Delivered'
                                AND sub.delivered_at IS NOT NULL
                                AND sub.delivery_date IS NOT NULL
                                AND DATE(sub.delivered_at) <= sub.delivery_date
                               THEN 1 ELSE 0 END), 0)                        AS on_time
           FROM (
             -- Deliveries via delivery_assignments
             SELECT da.order_id, o.status, o.total, o.delivery_date, dh.delivered_at
             FROM delivery_assignments da
             JOIN orders o ON o.id = da.order_id AND o.deleted_at IS NULL
             LEFT JOIN (
               SELECT order_id, MIN(created_at) AS delivered_at
               FROM order_status_history
               WHERE new_status = 'Delivered'
               GROUP BY order_id
             ) dh ON dh.order_id = o.id
             WHERE (
               da.driver_username = ?
               OR (? != '' AND LOWER(da.driver_username) = LOWER(?))
             )
             AND da.claimed_at BETWEEN ? AND ?

             UNION

             -- Deliveries via order_status_history or assigned_to
             SELECT o.id AS order_id, o.status, o.total, o.delivery_date, dh.delivered_at
             FROM orders o
             LEFT JOIN (
               SELECT order_id, MIN(created_at) AS delivered_at
               FROM order_status_history
               WHERE new_status = 'Delivered'
               GROUP BY order_id
             ) dh ON dh.order_id = o.id
             WHERE o.deleted_at IS NULL
               AND (
                 o.assigned_to LIKE CONCAT('%', ?, '%')
                 OR (? != '' AND o.assigned_to LIKE CONCAT('%', ?, '%'))
                 OR EXISTS (
                   SELECT 1 FROM order_status_history osh
                   WHERE osh.order_id = o.id
                     AND (
                       osh.changed_by = ?
                       OR (? != '' AND LOWER(osh.changed_by) = LOWER(?))
                     )
                     AND osh.created_at BETWEEN ? AND ?
                 )
               )
           ) sub`,
          [
            uName, tgUsername, tgUsername, fromDate, toDate,
            uName, tgUsername, tgUsername, uName, tgUsername, tgUsername, fromDate, toDate,
          ]
        ) as [any[], any];

        let rejected = 0;
        try {
          const [rejRows] = await pool.query(
            `SELECT COUNT(*) AS rejected
             FROM delivery_rejections
             WHERE (driver_username = ? OR (? != '' AND LOWER(driver_username) = LOWER(?)))
               AND rejected_at BETWEEN ? AND ?`,
            [uName, tgUsername, tgUsername, fromDate, toDate]
          ) as [any[], any];
          rejected = Number(rejRows[0]?.rejected || 0);
        } catch {
          rejected = 0;
        }

        const d = deliveryRows[0] || {};
        const assigned = Number(d.total_assigned || 0);
        const deliveredCount = Number(d.delivered || 0);
        const onTime   = Number(d.on_time || 0);
        const promised = Number(d.with_promised_date || 0);

        delivery = {
          total_assigned:   assigned,
          delivered:        deliveredCount,
          cancelled:        Number(d.cancelled || 0),
          pending:          Number(d.pending || 0),
          revenue:          Number(d.revenue || 0),
          open_revenue:     Number(d.open_revenue || 0),
          rejected,
          delivery_rate:    assigned > 0
            ? Number(((deliveredCount / assigned) * 100).toFixed(1))
            : 0,
          acceptance_rate:  assigned + rejected > 0
            ? Number(((assigned / (assigned + rejected)) * 100).toFixed(1))
            : 0,
          on_time_rate:     promised > 0 ? Number(((onTime / promised) * 100).toFixed(1)) : 0,
        };

        // A driver role with no jobs in the window still gets the delivery
        // KPI layout (all zeroes); a salesperson who happens to drive only
        // gets it when there is delivery work to report, so their ordinary
        // sales drill-down is unchanged.
        if (staffRows[0].role !== "delivery" && assigned === 0 && rejected === 0) {
          delivery = null;
        }
      }

      res.json({
        success: true,
        data: {
          staff: staffRows[0],
          summary: {
            // Sales: what this person entered that was not cancelled, returned
            // or raised as an issue. Delivered and open are shown apart so an
            // open order is never read as money already earned.
            total_orders:      totalOrders,
            delivered,
            open_orders:       openOrders,
            delivered_value:   Math.round(deliveredValue),
            open_value:        Math.round(openValue),
            of_which_delivered: deliveredOverall,
            cancelled_or_issue: problems,
            revenue,
            avg_order_value:   Math.round(avgOrderValue),
            delivery_rate:     Number(deliveryRate.toFixed(1)),
            cancellation_rate: Number(cancellationRate.toFixed(1)),
            orders_per_day:    Number(ordersPerDay.toFixed(1)),
            window_extended_days: drill.extends ? 2 : 0,
          },
          delivery,
          revenue_over_time: revenueRows,
          by_channel:        channelRows,
          top_products:      productRows,
          by_city:           cityRows,
          peak_hours:        hourRows,
          recent_orders:     recentRows,
        },
      });
    } catch (err) {
      log.error("Failed to fetch staff performance", err);
      res.status(500).json({ success: false, error: "Internal server error" });
    }
  }
);

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/staff/delivery-performance — delivery team performance rollup
// Tracks orders accepted/delivered/rejected by delivery drivers, with
// custom date filtering, day/week/month grouping, and location patterns.
// ─────────────────────────────────────────────────────────────────────────────
function getWeekNumber(d: Date): number {
  // ISO week: Thursday-based week, week 1 contains the first Thursday of the year.
  const copy = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  copy.setUTCDate(copy.getUTCDate() + 4 - (copy.getUTCDay() || 7));
  const yearStart = new Date(Date.UTC(copy.getFullYear(), 0, 1));
  return Math.ceil(((copy.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
}

router.get(
  "/delivery-performance",
  authenticate,
  authorise("admin", "manager", "tech_support"),
  async (req: Request, res: Response): Promise<void> => {
    const log = createLogger(req);
    try {
      const {
        driver,
        from,
        to,
        period = "day",
        city,
        location,
        status,
        page = "1",
        limit = "50",
      } = req.query as Record<string, string>;

      const pageNum  = Math.max(1, parseInt(page, 10));
      const limitNum = Math.min(200, Math.max(1, parseInt(limit, 10)));
      const offset   = (pageNum - 1) * limitNum;

      // ── Build shared WHERE clauses ──────────────────────────────────
      const conditions: string[] = ["o.deleted_at IS NULL"];
      const values: unknown[] = [];
      const rejConditions: string[] = ["1=1"];
      const rejValues: unknown[] = [];

      const addDateFilter = (conds: string[], vals: unknown[], col: string) => {
        if (from && to) {
          conds.push(`${col} BETWEEN ? AND ?`);
          vals.push(`${from} 00:00:00`, `${to} 23:59:59`);
        } else if (from) {
          conds.push(`${col} >= ?`);
          vals.push(`${from} 00:00:00`);
        } else if (to) {
          conds.push(`${col} <= ?`);
          vals.push(`${to} 23:59:59`);
        }
      };

      addDateFilter(conditions, values, "da.claimed_at");
      addDateFilter(rejConditions, rejValues, "dr.rejected_at");

      if (driver) {
        conditions.push("da.driver_username = ?");
        values.push(driver);
        rejConditions.push("dr.driver_username = ?");
        rejValues.push(driver);
      }
      if (city) {
        conditions.push("o.city LIKE ?");
        values.push(`%${city}%`);
      }
      if (location) {
        conditions.push("o.location LIKE ?");
        values.push(`%${location}%`);
      }
      if (status) {
        conditions.push("o.status = ?");
        values.push(status);
      }

      const where = `WHERE ${conditions.join(" AND ")}`;
      const rejWhere = `WHERE ${rejConditions.join(" AND ")}`;

      // ── 1. All accepted deliveries in range (base dataset) ──────────
      const [baseRows] = await pool.query(
        `SELECT
           da.order_id,
           da.driver_username,
           da.claimed_at,
           da.delivered_at,
           o.status,
           o.city,
           o.location,
           o.delivery_date,
           o.created_at,
           su.full_name AS driver_full_name,
           su.id AS driver_staff_id
         FROM delivery_assignments da
         JOIN orders o ON o.id = da.order_id
         LEFT JOIN staff_users su ON su.username = da.driver_username AND su.deleted_at IS NULL
         ${where}
         ORDER BY da.claimed_at DESC`,
        values
      ) as [any[], any];

      // ── 2. Rejections per driver ────────────────────────────────────
      const [rejRows] = await pool.query(
        `SELECT driver_username, COUNT(*) AS rejected_count
         FROM delivery_rejections dr
         ${rejWhere}
         GROUP BY driver_username`,
        rejValues
      ) as [any[], any];

      const rejMap = new Map<string, number>();
      for (const r of rejRows) rejMap.set(r.driver_username, Number(r.rejected_count || 0));

      // ── 3. Summary KPIs ─────────────────────────────────────────────
      const totalAssigned = baseRows.length;
      const totalDelivered = baseRows.filter((r) => r.status === "Delivered").length;
      const totalRejected = Array.from(rejMap.values()).reduce((a, b) => a + b, 0);
      const totalPending = totalAssigned - totalDelivered;

      const acceptRate = totalAssigned > 0 ? (totalAssigned / (totalAssigned + totalRejected)) * 100 : 0;
      const rejectRate = (totalAssigned + totalRejected) > 0 ? (totalRejected / (totalAssigned + totalRejected)) * 100 : 0;
      const completionRate = totalAssigned > 0 ? (totalDelivered / totalAssigned) * 100 : 0;

      const firstClaim = baseRows.length > 0
        ? baseRows.reduce((min: Date, r: any) => (new Date(r.claimed_at) < min ? new Date(r.claimed_at) : min), new Date(baseRows[0].claimed_at))
        : null;
      const lastClaim = baseRows.length > 0
        ? baseRows.reduce((max: Date, r: any) => (new Date(r.claimed_at) > max ? new Date(r.claimed_at) : max), new Date(baseRows[0].claimed_at))
        : null;
      const daySpan = firstClaim && lastClaim ? Math.max(1, Math.ceil((lastClaim.getTime() - firstClaim.getTime()) / 86_400_000) + 1) : 1;
      const weekSpan = Math.max(1, Math.ceil(daySpan / 7));
      const avgPerDay = totalAssigned / daySpan;
      const avgPerWeek = totalAssigned / weekSpan;

      // ── 4. Time series grouped by period ────────────────────────────
      const periodKey = (dateStr: string): string => {
        const d = new Date(dateStr);
        if (period === "week") {
          return `${d.getFullYear()}-W${String(getWeekNumber(d)).padStart(2, "0")}`;
        }
        if (period === "month") {
          return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
        }
        // day (default)
        return d.toISOString().split("T")[0] ?? "";
      };

      const tsMap = new Map<string, { accepted: number; delivered: number }>();
      for (const r of baseRows) {
        const key = periodKey(String(r.claimed_at ?? ""));
        if (!tsMap.has(key)) tsMap.set(key, { accepted: 0, delivered: 0 });
        const bucket = tsMap.get(key)!;
        bucket.accepted += 1;
        if (r.status === "Delivered") bucket.delivered += 1;
      }
      const timeSeries = Array.from(tsMap.entries())
        .map(([periodLabel, counts]) => ({
          period: periodLabel,
          accepted: counts.accepted,
          delivered: counts.delivered,
        }))
        .sort((a, b) => a.period.localeCompare(b.period));

      // ── 5. Per-driver breakdown ─────────────────────────────────────
      const driverMap = new Map<string, {
        driver_username: string;
        driver_staff_id: string | null;
        driver_full_name: string | null;
        accepted: number;
        delivered: number;
        rejected: number;
      }>();
      for (const r of baseRows) {
        const key = r.driver_username;
        if (!driverMap.has(key)) {
          driverMap.set(key, {
            driver_username: key,
            driver_staff_id: r.driver_staff_id ?? null,
            driver_full_name: r.driver_full_name ?? null,
            accepted: 0,
            delivered: 0,
            rejected: rejMap.get(key) || 0,
          });
        }
        const b = driverMap.get(key)!;
        b.accepted += 1;
        if (r.status === "Delivered") b.delivered += 1;
      }
      const byDriver = Array.from(driverMap.values())
        .map((d) => ({
          ...d,
          accept_rate: d.accepted > 0 ? Number(((d.accepted / (d.accepted + d.rejected)) * 100).toFixed(1)) : 0,
          reject_rate: (d.accepted + d.rejected) > 0 ? Number(((d.rejected / (d.accepted + d.rejected)) * 100).toFixed(1)) : 0,
          completion_rate: d.accepted > 0 ? Number(((d.delivered / d.accepted) * 100).toFixed(1)) : 0,
        }))
        .sort((a, b) => b.accepted - a.accepted);

      // ── 6. Location pattern analysis (delivered orders only) ────────
      const locMap = new Map<string, { city: string; location: string | null; delivered: number }>();
      for (const r of baseRows) {
        if (r.status !== "Delivered") continue;
        const key = `${r.city}||${r.location ?? ""}`;
        if (!locMap.has(key)) locMap.set(key, { city: r.city, location: r.location ?? null, delivered: 0 });
        locMap.get(key)!.delivered += 1;
      }
      const totalDeliveredCount = totalDelivered || 1;
      const byLocation = Array.from(locMap.values())
        .map((l) => ({ ...l, pct: Number(((l.delivered / totalDeliveredCount) * 100).toFixed(1)) }))
        .sort((a, b) => b.delivered - a.delivered);

      // ── 7. Recent deliveries (paginated) ────────────────────────────
      const recent = baseRows.slice(offset, offset + limitNum).map((r) => ({
        order_id: r.order_id,
        driver_username: r.driver_username,
        driver_full_name: r.driver_full_name,
        city: r.city,
        location: r.location,
        status: r.status,
        claimed_at: r.claimed_at,
        delivered_at: r.delivered_at,
        delivery_date: r.delivery_date,
      }));

      log.info("Delivery performance fetched", {
        totalAssigned,
        totalDelivered,
        totalRejected,
        driverCount: driverMap.size,
      });

      res.json({
        success: true,
        data: {
          summary: {
            total_assigned: totalAssigned,
            total_delivered: totalDelivered,
            total_rejected: totalRejected,
            total_pending: totalPending,
            accept_rate: Number(acceptRate.toFixed(1)),
            reject_rate: Number(rejectRate.toFixed(1)),
            completion_rate: Number(completionRate.toFixed(1)),
            avg_orders_per_day: Number(avgPerDay.toFixed(1)),
            avg_orders_per_week: Number(avgPerWeek.toFixed(1)),
          },
          time_series: timeSeries,
          by_driver: byDriver,
          by_location: byLocation,
          recent_deliveries: recent,
        },
        meta: { total: totalAssigned, page: pageNum, limit: limitNum, pages: Math.ceil(totalAssigned / limitNum) },
      });
    } catch (err) {
      log.error("Failed to fetch delivery performance", err);
      res.status(500).json({ success: false, error: "Internal server error" });
    }
  }
);

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/staff/:id
// ─────────────────────────────────────────────────────────────────────────────
router.get(
  "/:id",
  authenticate,
  authorise("admin", "manager", "tech_support"),
  async (req: Request, res: Response): Promise<void> => {
    const log = createLogger(req);
    try {
      const staffId = entityIdParam(req.params.id);
      if (!staffId) {
        res.status(400).json({ success: false, error: "Invalid staff ID" });
        return;
      }
      const [rows] = await pool.query(
        `SELECT id, username, full_name, role, email, phone, telegram_username, active,
                two_factor_enabled, created_at, updated_at
         FROM staff_users
          WHERE id = ? AND deleted_at IS NULL`,
        [staffId]
      ) as [any[], any];

      if (!rows[0]) {
        res.status(404).json({ success: false, error: "Staff member not found" });
        return;
      }
      res.json({ success: true, data: rows[0] });
    } catch (err) {
      log.error("Failed to fetch staff member", err);
      res.status(500).json({ success: false, error: "Internal server error" });
    }
  }
);

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/staff  — create
// ─────────────────────────────────────────────────────────────────────────────
router.post(
  "/",
  authenticate,
  authorise("admin"),
  // Creating a user is enough for permanent takeover — CreateStaffSchema
  // accepts any role, including admin. DELETE and the password routes below
  // already require 2FA; this one did not.
  //
  // require2FA is fail-closed: the account must have 2FA enabled AND
  // present a valid code. An administrator with 2FA off used to reach
  // this route with no second factor at all. On the one route that can
  // mint an admin, that is the whole point.
  require2FA,
  async (req: Request, res: Response): Promise<void> => {
    const log = createLogger(req);
    try {
      const { username, password, full_name, role, email, phone, location, telegram_username } = req.body as {
        username?: string; password?: string; full_name?: string;
        role?: string; email?: string; phone?: string; location?: string; telegram_username?: string;
      };

      if (!username || !password || !full_name || !role) {
        res.status(400).json({ success: false, error: "username, password, full_name, and role are required." });
        return;
      }
      if (!isValidRole(role)) {
        res.status(400).json({ success: false, error: `Invalid role. Must be one of: ${VALID_ROLES.join(", ")}.` });
        return;
      }
      if (password.length < 8) {
        res.status(400).json({ success: false, error: "Password must be at least 8 characters." });
        return;
      }

      const [existing] = await pool.query(
        `SELECT id FROM staff_users WHERE username = ? AND deleted_at IS NULL`,
        [username.toLowerCase()]
      ) as [any[], any];
      if (existing.length > 0) {
        res.status(409).json({ success: false, error: "Username already exists." });
        return;
      }

      const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);
      const newId        = crypto.randomUUID();

      await pool.query(
        `INSERT INTO staff_users (id, username, password_hash, full_name, role, email, phone, location, telegram_username)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [newId, username.toLowerCase(), passwordHash, full_name, role, email ?? null, phone ?? null, location ?? null, telegram_username ?? null]
      );

      await pool.query(
        `INSERT INTO audit_log (table_name, record_id, actor, action, new_values)
         VALUES ('staff_users', ?, ?, 'STAFF_CREATED', ?)`,
        [newId, req.user!.id, JSON.stringify({ username, full_name, role, location })]
      ).catch(() => {});

      log.info("Staff created", { newId, username, role });
      res.status(201).json({ success: true, data: { id: newId, username, full_name, role, location } });
    } catch (err) {
      log.error("Failed to create staff", err);
      res.status(500).json({ success: false, error: "Internal server error" });
    }
  }
);

// ─────────────────────────────────────────────────────────────────────────────
// PATCH /api/staff/:id  — update
// ─────────────────────────────────────────────────────────────────────────────
router.patch(
  "/:id",
  authenticate,
  authorise("admin"),
  // `role` is in the updatable set, so this is an escalation primitive as
  // well as an edit. Requires 2FA for the same reason DELETE does.
  //
  // require2FA is fail-closed: promoting a role to admin must not be
  // possible by an administrator account that has 2FA off.
  require2FA,
  async (req: Request, res: Response): Promise<void> => {
    const log = createLogger(req);
    try {
      const staffId = entityIdParam(req.params.id);
      if (!staffId) {
        res.status(400).json({ success: false, error: "Invalid staff ID" });
        return;
      }

      const { full_name, role, email, phone, location, telegram_username, active, password, new_password } = req.body as {
        full_name?: string; role?: string; email?: string; phone?: string; location?: string; telegram_username?: string; active?: boolean;
        password?: string; new_password?: string;
      };

      if (role && !isValidRole(role)) {
        res.status(400).json({ success: false, error: `Invalid role. Must be one of: ${VALID_ROLES.join(", ")}.` });
        return;
      }

      // Prevent deactivating or demoting the last active administrator (F-13)
      if (active === false || (role && role !== "admin")) {
        const [targetRows] = await pool.query(
          `SELECT role, active FROM staff_users WHERE id = ? AND deleted_at IS NULL`,
          [staffId]
        ) as [any[], any];

        if (targetRows[0]?.role === "admin" && Boolean(targetRows[0]?.active)) {
          const [adminCountRows] = await pool.query(
            `SELECT COUNT(*) AS active_admins
             FROM staff_users
             WHERE role = 'admin' AND active = true AND deleted_at IS NULL AND id != ?`,
            [staffId]
          ) as [any[], any];

          if (Number(adminCountRows[0]?.active_admins || 0) === 0) {
            res.status(400).json({
              success: false,
              error: "Cannot deactivate or demote the last active administrator.",
            });
            return;
          }
        }
      }

      const updates: string[] = [];
      const values:  unknown[] = [];

      for (const [field, val] of Object.entries({ full_name, role, email, phone, location, telegram_username, active })) {
        if (val !== undefined) { updates.push(`${field} = ?`); values.push(val); }
      }

      const rawPassword = password || new_password;
      let passwordChanged = false;
      if (rawPassword !== undefined && rawPassword !== "") {
        if (typeof rawPassword !== "string" || rawPassword.length < 8) {
          res.status(400).json({ success: false, error: "Password must be at least 8 characters." });
          return;
        }
        const passwordHash = await bcrypt.hash(rawPassword, BCRYPT_ROUNDS);
        updates.push("password_hash = ?");
        values.push(passwordHash);
        passwordChanged = true;
      }

      if (updates.length === 0) {
        res.status(400).json({ success: false, error: "No valid fields to update." });
        return;
      }

      values.push(staffId);
      const [result] = await pool.query(
        `UPDATE staff_users SET ${updates.join(", ")}, updated_at = NOW()
         WHERE id = ? AND deleted_at IS NULL`,
        values
      ) as [any, any];

      if (result.affectedRows === 0) {
        res.status(404).json({ success: false, error: "Staff member not found." });
        return;
      }

      invalidateUserStatusCache(staffId);
      if (active === false || passwordChanged) {
        // A credential change, or a deactivation, ends every session of
        // that account - including the access tokens that were already
        // handed out (ASE-2026-018).
        await revokeUserSessions(staffId);
      }
      log.info("Staff updated", { staffId: req.params.id });
      res.json({ success: true, data: { message: "Staff updated." } });
    } catch (err) {
      log.error("Failed to update staff", err);
      res.status(500).json({ success: false, error: "Internal server error" });
    }
  }
);

// ─────────────────────────────────────────────────────────────────────────────
// PUT /api/staff/:id/password  — admin password reset
// ─────────────────────────────────────────────────────────────────────────────
router.put(
  "/:id/password",
  authenticate,
  authorise("admin"),
  // Resetting any user's password is a full account takeover. The sibling
  // PATCH /:id/password below already required 2FA; this duplicate PUT did
  // not, so the control was one endpoint away from being meaningless.
  require2FA,
  async (req: Request, res: Response): Promise<void> => {
    const log = createLogger(req);
    try {
      const staffId = entityIdParam(req.params.id);
      if (!staffId) {
        res.status(400).json({ success: false, error: "Invalid staff ID" });
        return;
      }
      const rawPassword = req.body.password || req.body.new_password;
      if (!rawPassword || typeof rawPassword !== "string" || rawPassword.length < 8) {
        res.status(400).json({ success: false, error: "Password must be at least 8 characters." });
        return;
      }
      const passwordHash = await bcrypt.hash(rawPassword, BCRYPT_ROUNDS);
      const [result] = await pool.query(
        `UPDATE staff_users SET password_hash = ?, must_change_password = 0, updated_at = NOW() WHERE id = ? AND deleted_at IS NULL`,
        [passwordHash, staffId]
      ) as [any, any];
      if (result.affectedRows === 0) {
        res.status(404).json({ success: false, error: "Staff member not found." });
        return;
      }

      // Revoke all sessions after password change
      await revokeUserSessions(staffId);

      log.info("Staff password reset", { staffId, by: req.user!.id });
      res.json({ success: true, data: { message: "Password updated. All sessions revoked." } });
    } catch (err) {
      log.error("Failed to reset password", err);
      res.status(500).json({ success: false, error: "Internal server error" });
    }
  }
);

// ─────────────────────────────────────────────────────────────────────────────
// DELETE /api/staff/:id  — soft-delete (admin + 2FA)
// ─────────────────────────────────────────────────────────────────────────────
router.delete(
  "/:id",
  authenticate,
  authorise("admin"),
  require2FA,
  async (req: Request, res: Response): Promise<void> => {
    const log = createLogger(req);
    try {
      const staffId = entityIdParam(req.params.id);
      if (!staffId) {
        res.status(400).json({ success: false, error: "Invalid staff ID" });
        return;
      }
      if (staffId === req.user!.id) {
        res.status(400).json({ success: false, error: "Cannot deactivate your own account." });
        return;
      }

      // Prevent deactivating or deleting the last active administrator (F-13)
      const [targetRows] = await pool.query(
        `SELECT role, active FROM staff_users WHERE id = ? AND deleted_at IS NULL`,
        [staffId]
      ) as [any[], any];

      if (targetRows[0]?.role === "admin" && Boolean(targetRows[0]?.active)) {
        const [adminCountRows] = await pool.query(
          `SELECT COUNT(*) AS active_admins
           FROM staff_users
           WHERE role = 'admin' AND active = true AND deleted_at IS NULL AND id != ?`,
          [staffId]
        ) as [any[], any];

        if (Number(adminCountRows[0]?.active_admins || 0) === 0) {
          res.status(400).json({
            success: false,
            error: "Cannot deactivate or delete the last active administrator.",
          });
          return;
        }
      }

      const [result] = await pool.query(
        `UPDATE staff_users SET active = false, deleted_at = NOW(), updated_at = NOW()
         WHERE id = ? AND deleted_at IS NULL`,
        [staffId]
      ) as [any, any];

      if (result.affectedRows === 0) {
        res.status(404).json({ success: false, error: "Staff member not found." });
        return;
      }

      // Revoke all active sessions for deleted user
      await revokeUserSessions(staffId);

      await pool.query(
        `INSERT INTO audit_log (table_name, record_id, actor, action, old_values)
         VALUES ('staff_users', ?, ?, 'DELETE', ?)`,
        [staffId, req.user!.id, JSON.stringify({ deleted: staffId })]
      ).catch(() => {});

      invalidateUserStatusCache(staffId);
      log.info("Staff soft-deleted", { staffId });
      res.json({ success: true, data: { message: "Staff deactivated." } });
    } catch (err) {
      log.error("Failed to delete staff", err);
      res.status(500).json({ success: false, error: "Internal server error" });
    }
  }
);

// ─────────────────────────────────────────────────────────────────────────────
// PATCH /api/staff/:id/password  — reset another user's password (admin + 2FA)
// ─────────────────────────────────────────────────────────────────────────────
router.patch(
  "/:id/password",
  authenticate,
  authorise("admin"),
  require2FA,
  async (req: Request, res: Response): Promise<void> => {
    const log = createLogger(req);
    try {
      const staffId = entityIdParam(req.params.id);
      if (!staffId) {
        res.status(400).json({ success: false, error: "Invalid staff ID" });
        return;
      }

      const rawPassword = req.body.password || req.body.new_password;
      if (!rawPassword || typeof rawPassword !== "string" || rawPassword.length < 8) {
        res.status(400).json({ success: false, error: "Password must be at least 8 characters." });
        return;
      }

      const [existing] = await pool.query(
        `SELECT id FROM staff_users WHERE id = ? AND deleted_at IS NULL`, [staffId]
      ) as [any[], any];
      if (!existing[0]) {
        res.status(404).json({ success: false, error: "Staff member not found." });
        return;
      }

      const passwordHash = await bcrypt.hash(rawPassword, BCRYPT_ROUNDS);
      await pool.query(
        `UPDATE staff_users SET password_hash = ?, must_change_password = 0, updated_at = NOW() WHERE id = ?`,
        [passwordHash, staffId]
      );

      // Revoke all sessions after password change
      await revokeUserSessions(staffId);

      log.info("Staff password reset", { staffId, by: req.user!.id });
      res.json({ success: true, data: { message: "Password updated. All sessions revoked." } });
    } catch (err) {
      log.error("Failed to reset password", err);
      res.status(500).json({ success: false, error: "Internal server error" });
    }
  }
);

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/staff/2fa/setup  — generate TOTP secret + QR code for caller
// ─────────────────────────────────────────────────────────────────────────────
router.post(
  "/2fa/setup",
  authenticate,
  async (req: Request, res: Response): Promise<void> => {
    const log = createLogger(req);
    try {
      const [rows] = await pool.query(
        `SELECT username, two_factor_enabled FROM staff_users WHERE id = ? AND active = true`,
        [req.user!.id]
      ) as [any[], any];

      if (!rows[0]) {
        res.status(404).json({ success: false, error: "User not found." });
        return;
      }
      if (rows[0].two_factor_enabled) {
        res.status(409).json({ success: false, error: "2FA is already enabled. Disable it first to reset." });
        return;
      }

      const secret      = generateSecret();
      const otpauthUrl  = generateURI({ secret, issuer: "Asella Organic", label: rows[0].username });
      const qrCodeData  = await qrcode.toDataURL(otpauthUrl);

      // Store secret (not yet enabled — enabled only after /2fa/verify)
      //
      // The seed is encrypted at rest (ASE-2026-020). It is the second
      // factor: whoever can read it can generate the codes, so it never
      // touches the database in the clear.
      await pool.query(
        `UPDATE staff_users SET two_factor_secret = ?, updated_at = NOW() WHERE id = ?`,
        [encryptSecret(secret), req.user!.id]
      );

      log.info("2FA setup initiated", { userId: req.user!.id });
      res.json({
        success: true,
        data: {
          message:          "Scan the QR code with your authenticator app, then call POST /api/staff/2fa/verify.",
          qr_code:          qrCodeData,
          manual_entry_key: secret,
        },
      });
    } catch (err) {
      if (err instanceof TwoFaKeyConfigError) {
        log.error("2FA setup failed", err.message);
        res.status(503).json({
          success: false,
          error: "Two-factor setup is not available on this server.",
        });
        return;
      }
      log.error("2FA setup failed", err);
      res.status(500).json({ success: false, error: "Internal server error" });
    }
  }
);

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/staff/2fa/verify  — confirm TOTP code and enable 2FA
// ─────────────────────────────────────────────────────────────────────────────
router.post(
  "/2fa/verify",
  authenticate,
  async (req: Request, res: Response): Promise<void> => {
    const log = createLogger(req);
    try {
      const { token } = req.body as { token?: string };
      if (!token) {
        res.status(400).json({ success: false, error: "token is required." });
        return;
      }

      const [rows] = await pool.query(
        `SELECT two_factor_secret, two_factor_enabled FROM staff_users WHERE id = ?`,
        [req.user!.id]
      ) as [any[], any];

      const staff = rows[0];
      if (!staff?.two_factor_secret) {
        res.status(400).json({ success: false, error: "No 2FA setup found. Call POST /api/staff/2fa/setup first." });
        return;
      }
      if (staff.two_factor_enabled) {
        res.status(409).json({ success: false, error: "2FA is already enabled." });
        return;
      }

      const isValid = verifyTotp(token, decryptSecret(staff.two_factor_secret));
      if (!isValid) {
        res.status(401).json({ success: false, error: "Invalid TOTP code. Please try again." });
        return;
      }

      await pool.query(
        `UPDATE staff_users SET two_factor_enabled = true, updated_at = NOW() WHERE id = ?`,
        [req.user!.id]
      );

      log.info("2FA enabled", { userId: req.user!.id });
      res.json({ success: true, data: { message: "2FA has been enabled for your account." } });
    } catch (err) {
      if (err instanceof TwoFaKeyConfigError) {
        log.error("2FA verify failed", err.message);
        res.status(503).json({
          success: false,
          error: "Two-factor verification is not available on this server.",
        });
        return;
      }
      log.error("2FA verify failed", err);
      res.status(500).json({ success: false, error: "Internal server error" });
    }
  }
);

// ─────────────────────────────────────────────────────────────────────────────
// DELETE /api/staff/2fa/disable  — disable 2FA (requires current valid token)
// ─────────────────────────────────────────────────────────────────────────────
router.delete(
  "/2fa/disable",
  authenticate,
  require2FA,
  async (req: Request, res: Response): Promise<void> => {
    const log = createLogger(req);
    try {
      await pool.query(
        `UPDATE staff_users
         SET two_factor_enabled = false, two_factor_secret = NULL, updated_at = NOW()
         WHERE id = ?`,
        [req.user!.id]
      );
      log.info("2FA disabled", { userId: req.user!.id });
      res.json({ success: true, data: { message: "2FA has been disabled." } });
    } catch (err) {
      log.error("2FA disable failed", err);
      res.status(500).json({ success: false, error: "Internal server error" });
    }
  }
);

export default router;
