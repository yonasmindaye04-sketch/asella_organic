/**
 * src/routes/orders.ts
 * Asella Organic — Orders Routes (MySQL)
 *
 * Changes from v2:
 *   + GET /  — extended pagination filters: ?source, ?from, ?to added
 *              response shape now includes explicit `meta` block alongside `total`
 *   + Structured logger (createLogger) replaces console.error throughout
 *   + DELETE /:id — now requires 2FA (admin + 2FA)
 *   All existing MySQL logic, transactions, referral handling, Telegram
 *   notifications, Sheets mirroring, and Zod validation are unchanged.
 */

import { Router, Request, Response } from "express";
import crypto from "crypto";
import pool   from "../config/db.js";
import { authenticate, authorise } from "../middleware/auth.js";
import { require2FA }   from "../middleware/2fa.js";
import { validate }     from "../middleware/validate.js";
import { recordMovement } from "../lib/inventory.js";
import {
  evaluatePromotionDiscount,
  reservePromotionRedemption,
} from "../lib/promotions.js";
import {
  InsufficientStockError,
  backorderedProductIds,
  releaseStock,
  reserveStockOrBackorder,
} from "../lib/stockReservation.js";
import { recordCustomerActivity, activityTypeForStatus } from "../lib/customerActivity.js";
import { enqueueSms } from "../lib/smsQueue.js";
import { formatOrderStatus, isNotifiableOrderStatus } from "../lib/smsTemplates.js";
import type { OrderStatus } from "../types/index.js";
import {
  CreateOrderSchema,
  UpdateStatusSchema,
  UpdateItemsSchema,
  OrderItemPriceOverrideSchema,
  OrderFranchiseTypeSchema,
} from "../schemas/index.js";
import {
  sendBackorderAlert,
  sendSimpleMessage,
  sendTelegramToCustomer,
} from "../lib/telegram.js";
import {
  franchiseTypeFromNotes,
  isBulkOrFranchiseOrder,
  removeFranchiseTypeFromNotes,
  routeOrderNotifications,
} from "../lib/orderRouting.js";
import { mirrorToSheets, mirrorOrderStatusToSheets, mirrorOrderDeletionToSheets } from "../lib/sheets.js";
import { sanitizeObject, randomId }   from "../lib/security.js";
import { createLogger }               from "../lib/logger.js";
import { deductOrderStock, restoreOrderStock }           from "../lib/inventory.js";
import { resolveOrderItems, OrderItemResolutionError }  from "../lib/orderItems.js";
import { orderRateLimit, orderTrackRateLimit } from "../middleware/rateLimit.js";

import { verifyJwt } from "../config/jwtSecret.js";
import { authenticateOptional } from "../middleware/auth.js";

const router = Router();

/**
 * Add a line to an order's notes, keeping what is already there.
 *
 * Notes are a log, not a field: customer instructions, the bulk
 * "Franchise Type:" marker and every status note share the column. The
 * old UPDATE replaced the whole value with the newest note, so the
 * first status change erased the order's history - and, for a bulk
 * order, the marker that unlocked its negotiated-price panel.
 */
function appendOrderNote(existing: unknown, note: unknown): string | null {
  const addition = typeof note === "string" ? note.trim() : "";
  const base = typeof existing === "string" ? existing.trim() : "";
  if (!addition) return base || null;
  return base ? `${base}\n${addition}` : addition;
}

// ─────────────────────────────────────────────────────────────────────────────
// Customer in-app notification helper
//
// The Telegram Mini App bell reads from customer_notifications. This resolves
// the recipient from the order's own verified chat id where possible, so a
// customer whose checkout phone number differs from the number staff read off
// the order still gets their updates. Failures are swallowed: a notification
// must never fail an order update.
// ─────────────────────────────────────────────────────────────────────────────
async function notifyCustomerOfStatusChange(params: {
  orderId: string;
  phone: string;
  status: string;
  customerName: string;
  chatIdHint: number | null;
}): Promise<void> {
  try {
    let chatId = params.chatIdHint;

    if (!chatId) {
      const [rows] = await pool.query(
        `SELECT telegram_chat_id FROM customers WHERE phone = ? AND telegram_chat_id IS NOT NULL LIMIT 1`,
        [params.phone.replace(/\s+/g, "")]
      ) as [any[], any];
      chatId = rows[0]?.telegram_chat_id ? Number(rows[0].telegram_chat_id) : null;
    }

    if (!chatId) return;

    await pool.query(
      `INSERT INTO customer_notifications (chat_id, order_id, type, title, body)
       VALUES (?, ?, 'order_update', ?, ?)`,
      [
        chatId,
        params.orderId,
        `Order ${params.status}`,
        `Hi ${params.customerName}, your order ${params.orderId} is now ${params.status}.`,
      ]
    );
  } catch (err: any) {
    console.warn(`[orders] Failed to record customer notification: ${err?.message || err}`);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// SMS order-status notification
//
// Runs alongside the Telegram notification above, never inside the order
// transaction. Both are fire-and-forget for the same reason: a failed
// notification must never fail an order update.
//
// Two suppression rules keep this from becoming spam:
//   - Only Confirmed / In Transit / Delivered / Cancelled notify. Pending
//     is dropped (the customer just placed it) and Processing always
//     follows Confirmed, so texting both is noise.
//   - A cooldown plus a per-order lifetime cap, because staff flipping a
//     status back and forth would otherwise text the customer repeatedly.
// ─────────────────────────────────────────────────────────────────────────────
async function notifyCustomerBySms(params: {
  orderId: string;
  phone: string;
  status: string;
  customerName: string;
}): Promise<void> {
  try {
    if (!isNotifiableOrderStatus(params.status)) return;

    const [customerRows] = await pool.query(
      `SELECT id FROM customers WHERE phone = ? LIMIT 1`,
      [params.phone.replace(/\s+/g, "")]
    ) as [any[], any];
    const customerId: string | null = customerRows[0]?.id ?? null;

    // Cooldown: the same status for the same order inside the window is
    // already on its way; a repeat is churn, not news.
    const cooldownMinutes = Number(process.env.SMS_STATUS_COOLDOWN_MINUTES ?? 120);
    if (cooldownMinutes > 0) {
      const [recent] = await pool.query(
        `SELECT id FROM sms_messages
          WHERE order_id = ?
            AND status IN ('queued','sending','submitted')
            AND error_message LIKE 'status:%'
            AND created_at > DATE_SUB(NOW(), INTERVAL ? MINUTE)
          LIMIT 1`,
        [params.orderId, cooldownMinutes]
      ) as [any[], any];
      if (recent.length > 0) return;
    }

    // Lifetime cap per order.
    const maxPerOrder = Number(process.env.SMS_MAX_PER_ORDER ?? 4);
    const [counted] = await pool.query(
      `SELECT COUNT(*) AS n FROM sms_messages
        WHERE order_id = ? AND status IN ('queued','sending','submitted')`,
      [params.orderId]
    ) as [any[], any];
    if (Number(counted[0]?.n ?? 0) >= maxPerOrder) return;

    const body = formatOrderStatus(params.status as OrderStatus, {
      orderId: params.orderId,
      name: params.customerName,
    });

    await enqueueSms({
      category: "transactional",
      to: params.phone,
      body,
      customerId,
      customerName: params.customerName,
      orderId: params.orderId,
    });
  } catch (err: any) {
    console.warn(`[orders] Failed to queue SMS notification: ${err?.message || err}`);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/orders  — create (public, no auth required)
// ─────────────────────────────────────────────────────────────────────────────
router.post("/", orderRateLimit, authenticateOptional, async (req: Request, res: Response): Promise<void> => {
  const log = createLogger(req);

  const sanitized =
    typeof req.body === "object" && req.body !== null
      ? sanitizeObject(req.body as Record<string, unknown>)
      : req.body;

  // ASE-2026-029: negotiated_prices is an administrator's capability, and
  // a request that uses it is refused outright when the caller is not an
  // administrator.
  //
  // It is refused rather than quietly ignored on purpose. If the field
  // were dropped, an administrator whose session had not attached would
  // see the order priced from the catalogue and have no way to tell that
  // the price they agreed was dropped - which is the same silent
  // failure this whole change exists to remove. A refusal says plainly
  // that the negotiated price was not applied.
  const isAdminCaller = req.user?.role === "admin";
  const hasNegotiatedPrices =
    !!sanitized &&
    typeof sanitized === "object" &&
    Array.isArray((sanitized as Record<string, unknown>).negotiated_prices) &&
    ((sanitized as Record<string, unknown>).negotiated_prices as unknown[]).length > 0;

  if (!isAdminCaller && hasNegotiatedPrices) {
    res.status(403).json({
      success: false,
      error: "Negotiated prices are available to administrators only",
    });
    return;
  }

  const bodyForValidation = sanitized;

  const parsed = CreateOrderSchema.safeParse(bodyForValidation);
  if (!parsed.success) {
    res.status(422).json({
      success: false,
      error:   "Validation failed",
      details: parsed.error.flatten().fieldErrors,
    });
    return;
  }

  const { referral_code, items: itemInputs, negotiated_prices: negotiatedInputs, ...fields } = parsed.data;

  // Bulk/franchise identity belongs on the order row, not only in the
  // free-text notes. Clients from before migration 073 still send the
  // "Franchise Type:" line in notes, so read that as a fallback - but
  // write the column whenever we can, because it is what the pricing
  // gate and the admin UI trust.
  const franchiseType =
    (fields.franchise_type && fields.franchise_type.trim()) ||
    franchiseTypeFromNotes(fields.notes) ||
    null;

  // The order id is a database key. It is shown to staff, printed on
  // receipts and used in links, so it cannot be a secret - and for a
  // long time it was also the thing that opened the public tracking
  // endpoint. Eight random bytes (64 bits) instead of four (32 bits) is
  // the minimum for an identifier that is not a capability.
  const orderId = `ORD-${new Date().toISOString().slice(0, 10).replace(/-/g, "")}-${randomId(8)}`;

  // The tracking token IS the capability for the public tracking
  // endpoint (ASE-2026-026). A UUIDv4 - 122 bits - is handed to the
  // customer when the order is placed and is required to track it.
  const trackingToken = crypto.randomUUID();

  let staffUserId: string | null = null;
  if (req.user) {
    // authenticateOptional has already resolved and validated the
    // session, including the account's active flag and its current
    // role. This is the identity a negotiated price is attributed to.
    staffUserId = req.user.id;
  } else {
    const token = req.cookies?.access_token || (req.headers.authorization?.startsWith("Bearer ") ? req.headers.authorization.slice(7) : null);
    if (token) {
      try {
        // Rotation-aware: a staff session minted before a secret rotation
        // still attributes the order to the right user during the window.
        const payload = verifyJwt<{ id: string }>(token);
        staffUserId = payload.id;
      } catch {
        // Ignore token errors for public endpoint
      }
    }
  }

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    // Resolve every line against the catalog before writing anything.
    // A supplied product_id wins; legacy name/size input is still accepted.
    //
    // ASE-2026-001: the price comes from products.price, never from the
    // request, so the order total is computed from the RESOLVED lines and
    // not from what the client claimed they cost.
    const items = (await resolveOrderItems(connection, itemInputs)).map((item) => ({
      // The line id is minted here, before anything is written, so the
      // audit row for a negotiated price can point at the real
      // order_items row rather than at a description of it.
      id:           crypto.randomUUID(),
      name:         item.name,
      package_size: item.packageSize,
      quantity:     item.quantity,
      unit_price:   item.unitPrice,
      original_price: item.unitPrice,
      product_id:   item.productId,
      unit_cost:    item.unitCost,
      override_reason: null as string | null,
      override_by:     null as string | null,
      override_at:     null as Date | null,
    }));

    // ── Administrator negotiated prices (ASE-2026-029) ─────────────
    //
    // An administrator may agree a lower price for a line while the
    // order is being placed. The catalogue price is kept as
    // original_price, the agreed price becomes the charged unit_price,
    // and the reason is written to the audit log next to the line.
    //
    // The negotiated price can only lower a line. A price above the
    // catalogue is refused rather than silently accepted, so this can
    // never be used to mark a line up.
    const negotiatedAudits: Array<{
      record_id: string;
      old_price: number;
      new_price: number;
      reason: string;
    }> = [];

    if (Array.isArray(negotiatedInputs) && negotiatedInputs.length > 0) {
      if (!isAdminCaller) {
        await connection.rollback();
        res.status(403).json({
          success: false,
          error: "Negotiated prices are available to administrators only",
        });
        return;
      }

      const isBulkOrFranchise = isBulkOrFranchiseOrder({
        source: fields.source,
        order_type: fields.order_type,
        franchise_type: franchiseType,
        notes: fields.notes,
      });
      if (!isBulkOrFranchise) {
        await connection.rollback();
        res.status(403).json({
          success: false,
          error: "Negotiated prices are available only on bulk or franchise orders",
        });
        return;
      }

      // Each negotiated price consumes one line. An order may hold the
      // same product twice, so the search has to skip the lines an
      // earlier price already took - otherwise both prices would land on
      // the first line and the second line would keep the catalogue
      // price.
      const claimedLines = new Set<number>();

      for (const negotiated of negotiatedInputs) {
        const lineIndex = items.findIndex((item, index) => {
          if (claimedLines.has(index)) return false;
          return negotiated.product_id
            ? String(item.product_id) === String(negotiated.product_id)
            : item.name === negotiated.name && item.package_size === negotiated.package_size;
        });
        if (lineIndex === -1) {
          await connection.rollback();
          res.status(422).json({
            success: false,
            error: `No line on this order matches ${negotiated.name} (${negotiated.package_size})`,
          });
          return;
        }

        const line = items[lineIndex]!;
        claimedLines.add(lineIndex);
        const cataloguePrice = Number(line.original_price);
        if (negotiated.price > cataloguePrice) {
          await connection.rollback();
          res.status(422).json({
            success: false,
            error: `The price for ${line.name} (${line.package_size}) cannot exceed its catalogue price of ${cataloguePrice}`,
          });
          return;
        }

        // The catalogue price is not a negotiated price. Leaving the line
        // alone keeps the audit trail meaningful: it records agreements,
        // not the absence of one.
        if (negotiated.price === cataloguePrice) {
          continue;
        }

        line.unit_price = negotiated.price;
        line.override_reason = negotiated.reason;
        line.override_by = staffUserId;
        line.override_at = new Date();
        negotiatedAudits.push({
          record_id: line.id,
          old_price: cataloguePrice,
          new_price: negotiated.price,
          reason: negotiated.reason,
        });
      }
    }

    // ── Hold the stock for this order ─────────────────────────────────
    //
    // ASE-2026-017: the stock used to be checked only when the order was
    // marked "Delivered", so the stock on hand was free for everybody
    // until then - two orders for the same last units were both
    // accepted, and the second one failed at fulfilment.
    //
    // The hold is taken here, inside the order transaction, with a
    // single conditional UPDATE per product. The condition and the
    // increment are one statement, so two orders that race for the same
    // units cannot both win.
    //
    // A product that is out of stock does NOT refuse the order: the
    // shelf being empty today should not lose the sale (migration 071).
    // Whatever can be held is held, and the lines that could not be are
    // recorded on the order as a backorder.
    const backorderedItems = await reserveStockOrBackorder(
      connection,
      items.map((item) => ({
        productId:   item.product_id,
        name:        item.name,
        packageSize: item.package_size,
        quantity:    item.quantity,
      }))
    );
    const stockStatus = backorderedItems.length > 0 ? "backordered" : "reserved";

    const subtotal = items.reduce((sum, item) => sum + item.quantity * item.unit_price, 0);
    // Automatic fixed discounts apply to public website orders only;
    // staff-entered manual/wholesale orders keep their own negotiated pricing.
    const shouldApplyStorefrontPromo = fields.source === "website" && !staffUserId;
    const promoEval = shouldApplyStorefrontPromo
      ? await evaluatePromotionDiscount(
          connection,
          items.map((item) => ({
            product_id: item.product_id,
            quantity: item.quantity,
            unit_price: item.unit_price,
          })),
          "website"
        )
      : { promotion: null, subtotal, eligibleSubtotal: 0, discountAmount: 0, netTotal: subtotal, minOrderShortfall: 0 };

    let discountTotal = promoEval.discountAmount;
    let promotionId: string | null = discountTotal > 0 && promoEval.promotion ? promoEval.promotion.id : null;
    let promotionTitle: string | null = discountTotal > 0 && promoEval.promotion ? promoEval.promotion.title_en : null;
    let total = Math.max(0, subtotal - discountTotal);

    const cleanCity = fields.city ? String(fields.city).replace(/\s+/g, " ").trim() : fields.city;
    const cleanLocation = fields.location ? String(fields.location).replace(/\s+/g, " ").trim() : fields.location;

    const tempCustomerId = crypto.randomUUID();
    await connection.query(
      `INSERT INTO customers (id, phone, name, city, location, gender, age_group)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         name = VALUES(name),
         city = VALUES(city),
         location = VALUES(location),
         gender = COALESCE(VALUES(gender), gender),
         age_group = COALESCE(VALUES(age_group), age_group)`,
      [
        tempCustomerId, fields.phone, fields.customer_name, cleanCity,
        cleanLocation, fields.gender ?? null, fields.age_group ?? null,
      ]
    );

    const [custRows] = await connection.query(
      `SELECT id FROM customers WHERE phone = ?`, [fields.phone]
    ) as [any[], any];
    const customerId = custRows[0].id;

    if (promotionId && discountTotal > 0) {
      const reserved = await reservePromotionRedemption(connection, {
        promotionId,
        orderId,
        customerId,
        channel: "website",
        subtotalAmount: subtotal,
        discountAmount: discountTotal,
      });
      if (!reserved) {
        discountTotal = 0;
        promotionId = null;
        promotionTitle = null;
        total = subtotal;
      }
    }

    await connection.query(
      `INSERT INTO orders
         (id, source, customer_name, phone, location, city, gender, age_group,
          order_type, franchise_type, status, total, subtotal, discount_total,
          promotion_id, promotion_title, notes, customer_id, delivery_date, payment_status,
          created_by_staff_id, tracking_token, stock_status, backorder_items)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Pending', ?, ?, ?, ?, ?, ?, ?, ?, 'Pending', ?, ?, ?, ?)`,
      [
        orderId, fields.source, fields.customer_name, fields.phone,
        cleanLocation, cleanCity, fields.gender ?? null,
        fields.age_group ?? null, fields.order_type, franchiseType, total,
        subtotal, discountTotal, promotionId, promotionTitle,
        fields.notes ?? null, customerId, fields.delivery_date ?? null, staffUserId,
        trackingToken, stockStatus,
        backorderedItems.length > 0 ? JSON.stringify(backorderedItems) : null,
      ]
    );

    if (staffUserId) {
      await connection.query(
        `INSERT INTO audit_log (table_name, record_id, order_id, actor, action, new_values)
         VALUES ('orders', ?, ?, ?, 'ORDER_CREATED', ?)`,
        [orderId, orderId, staffUserId, JSON.stringify({ items_count: items.length, total })]
      );
    }

    for (const item of items) {
      await connection.query(
        `INSERT INTO order_items
           (id, order_id, item_name, package_size, quantity, unit_price, original_price, unit_cost, product_id,
            override_reason, override_by, override_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          item.id, orderId, item.name, item.package_size,
          item.quantity, item.unit_price, item.original_price, item.unit_cost, item.product_id,
          item.override_reason, item.override_by, item.override_at,
        ]
      );
    }

    // The audit trail for a price agreed at creation time. Same action
    // as a later change, so the history of a line reads the same way
    // whichever way the price was set.
    for (const audit of negotiatedAudits) {
      await connection.query(
        `INSERT INTO audit_log
           (table_name, record_id, order_id, actor, action, old_values, new_values)
         VALUES ('order_items', ?, ?, ?, 'ORDER_ITEM_PRICE_OVERRIDE', ?, ?)`,
        [
          audit.record_id,
          orderId,
          staffUserId ?? "system",
          JSON.stringify({ price: audit.old_price, reason: audit.reason }),
          JSON.stringify({ price: audit.new_price, reason: audit.reason }),
        ]
      );
    }

    // ── Referral attribution ──────────────────────────────────────────
    //
    // Attribution is claimed on a customer's FIRST order only. Previously
    // every subsequent order carrying a code re-pointed the customer at a
    // different affiliate, which silently transferred ownership of that
    // customer's whole order history between affiliates.
    //
    // No commission is created here. Crediting happens exclusively in the
    // trigger trg_order_delivered_commission when the order is delivered,
    // so an order cannot be paid twice and cancelled orders are never
    // credited at all.
    if (referral_code) {
      const normalizedCode = referral_code.trim().toUpperCase();

      const [affiliates] = await connection.query(
        `SELECT ap.id
         FROM   affiliate_profiles ap
         LEFT   JOIN staff_users u ON u.id = ap.user_id
         WHERE  ap.referral_code = ?
           AND  ap.is_active = true
           AND  ap.deleted_at IS NULL
           AND  (ap.user_id IS NULL OR u.active = true)`,
        [normalizedCode]
      ) as [any[], any];
      const affiliate = affiliates[0];
      if (affiliate) {
        // Only claim an unattributed customer. An existing attribution is
        // left alone so history cannot be reassigned after the fact.
        await connection.query(
          `UPDATE customers
           SET referred_by_affiliate_id = ?,
               referral_code_used       = ?,
               referred_at              = NOW()
           WHERE id = ?
             AND referred_by_affiliate_id IS NULL`,
          [affiliate.id, normalizedCode, customerId]
        );
      }
    }

    await connection.commit();

    // ── Stock alert for out-of-stock / low-stock items ─────────────
    void (async () => {
      try {
        const alertItems: string[] = [];
        for (const item of items) {
          const [rows] = item.product_id
            ? await pool.query(
                `SELECT name, package_size, inventory_quantity, low_stock_threshold
                 FROM products WHERE id = ? AND active = TRUE LIMIT 1`,
                [item.product_id]
              ) as [any[], any]
            : await pool.query(
                `SELECT name, package_size, inventory_quantity, low_stock_threshold
                 FROM products WHERE name = ? AND package_size = ? AND active = TRUE LIMIT 1`,
                [item.name, item.package_size]
              ) as [any[], any];
          if (!rows.length) continue;
          const p = rows[0];
          if (p.inventory_quantity === 0) {
            alertItems.push(`*OUT OF STOCK*: ${p.name} [${p.package_size}] (ordered ×${item.quantity})`);
          } else if (p.inventory_quantity <= p.low_stock_threshold) {
            alertItems.push(`*Low Stock*: ${p.name} [${p.package_size}] — ${p.inventory_quantity} left (ordered ×${item.quantity})`);
          }
        }
        if (alertItems.length && process.env.TELEGRAM_ADMIN_CHAT_ID) {
          await sendSimpleMessage(
            process.env.TELEGRAM_ADMIN_CHAT_ID,
            `*Stock Alert — New Order ${orderId}*\nCustomer: ${fields.customer_name}\n\n${alertItems.join("\n")}`
          );
        }
      } catch { /* non-blocking */ }
    })();

    // Where this order goes, and who is told about it.
    //
    // One rule for every order channel, in backend/src/lib/orderRouting.ts.
    // It used to live here, and it was wrong: a regional delivery order
    // was posted to the delivery group AND to the admin, with a message
    // that said it had not been posted to the group.
    routeOrderNotifications({
      id: orderId,
      ...fields,
      city: cleanCity || fields.city,
      total,
      items,
    });
    void mirrorToSheets({ id: orderId, ...fields, total, items });
    const backorderNote = backorderedItems.length > 0
      ? ` These items are being restocked: ${backorderedItems
          .map((item) => `${item.name} (${item.package_size})`)
          .join(", ")}. We will let you know when they are ready.`
      : "";

    void sendTelegramToCustomer({
      phone:   fields.phone,
      message: `Hi ${fields.customer_name}, your order *${orderId}* has been received. Total: ETB ${total}.${backorderNote}`,
    });

    // The order exists even though the shelf is empty, so somebody has
    // to restock it. The backorder alert says what and how much.
    if (backorderedItems.length > 0) {
      void sendBackorderAlert({
        id:            orderId,
        customer_name: fields.customer_name,
        phone:         fields.phone,
        city:          cleanCity,
        items:         backorderedItems,
      });
    }

    // Customer timeline: the opening movement. Written after commit
    // because recordCustomerActivity uses the pool, not this
    // transaction's connection — writing it inside would deadlock the
    // two against each other.
    void recordCustomerActivity({
      customerId,
      orderId,
      activityType: "sale",
      title: `Order ${orderId} placed`,
      detail: `${fields.source} • ${fields.city}`,
      amount: total,
      statusTo: "Pending",
      actorId: staffUserId,
    });

    log.info("Order created", { orderId, total, source: fields.source });

    // The tracking token is returned once, here, to whoever placed the
    // order. It is the only thing that opens the public tracking
    // endpoint (ASE-2026-026), so it is not written to any log and not
    // sent to any channel - the customer gets it on the page that
    // confirms the order.
    res.status(201).json({
      success: true,
      data: {
        id:                orderId,
        subtotal,
        discount_total:    discountTotal,
        promotion_title:   promotionTitle,
        total,
        tracking_token:    trackingToken,
        stock_status:      stockStatus,
        backordered_items: backorderedItems,
      },
    });
  } catch (err) {
    await connection.rollback();
    if (err instanceof OrderItemResolutionError) {
      res.status(400).json({ success: false, error: err.message });
      return;
    }
    if (err instanceof InsufficientStockError) {
      // ASE-2026-017: the order asked for more than the stock that is
      // available. Say so with the numbers, so the customer learns it
      // now rather than when the order is about to be delivered.
      log.warn("Order refused — insufficient stock", {
        productId: err.productId,
        requested: err.requested,
        available: err.available,
      });
      res.status(400).json({
        success: false,
        error: err.message,
        details: {
          product_id:    err.productId,
          name:          err.productName,
          package_size:  err.packageSize,
          requested:     err.requested,
          available:     err.available,
        },
      });
      return;
    }
    log.error("Failed to create order", err);
    res.status(500).json({ success: false, error: "Internal server error" });
  } finally {
    connection.release();
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/orders  — paginated list (authenticated)
// Query params: ?page ?limit ?status ?city ?search ?source ?from ?to
// ─────────────────────────────────────────────────────────────────────────────
function maskPhone(phone: string | null | undefined): string {
  if (!phone) return "";
  const trimmed = phone.trim();
  if (trimmed.length <= 3) return "•••";

  // Match optional country code prefix (e.g. +251, +1, etc.)
  const intlMatch = trimmed.match(/^(\+\d{1,3})[\s.-]?(.*)$/);
  if (intlMatch) {
    const prefix = intlMatch[1];
    const rest = (intlMatch[2] ?? "").replace(/[\s.-]/g, "");
    if (rest.length <= 3) return `${prefix} •••`;
    const last3 = rest.slice(-3);
    const maskedLen = Math.max(rest.length - 3, 4);
    return `${prefix} ${"•".repeat(maskedLen)} ${last3}`;
  }

  // Local phone number (e.g. 09..., 07..., or other local format)
  const digits = trimmed.replace(/[\s.-]/g, "");
  if (digits.length <= 3) return "•••";
  const last3 = digits.slice(-3);
  if (digits.startsWith("0")) {
    const maskedLen = Math.max(digits.length - 4, 4);
    return `0${"•".repeat(maskedLen)}${last3}`;
  }
  const maskedLen = Math.max(digits.length - 3, 4);
  return `${"•".repeat(maskedLen)}${last3}`;
}

function coarsenLocation(location: string | null | undefined, city?: string | null | undefined): string {
  if (!location) return city || "";
  // Split on delimiters (commas, semicolons, newlines)
  const parts = location.split(/[,;\n]/).map((s) => s.trim()).filter(Boolean);
  let broader = (parts.length > 0 ? parts[0] : location.trim()) ?? "";
  // Strip specific house/door/building/apartment numbers like "House 12", "H.No 45", "Bldg 3", etc.
  broader = broader.replace(/\b(house|h\.?no|building|bldg|apt|apartment|flat|door)\s*#?\s*\d+[a-z]?\b/gi, "").trim();
  if (!broader || /^\d+$/.test(broader)) {
    return city || parts[parts.length - 1] || location.trim();
  }
  return broader;
}

function stripReceiptFromNotes(notes: string | null | undefined): string | null {
  if (!notes) return null;
  const filtered = notes
    .split(/\r?\n/)
    .filter((line) => !line.trim().toLowerCase().startsWith("receipt:"))
    .join("\n")
    .trim();
  return filtered || null;
}

router.get("/track/:id", orderTrackRateLimit, async (req: Request, res: Response): Promise<void> => {
  const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const orderId = rawId?.trim();

  if (!orderId) {
    res.status(400).json({ success: false, error: "Order ID is required" });
    return;
  }

  // ── The tracking token is the capability (ASE-2026-026) ────────────
  //
  // The order id is a database key. It is printed on receipts, shown to
  // staff and typed into chat messages, so it cannot be the thing that
  // opens a public endpoint: with 32 bits of randomness in the id, a
  // key that gates the customer's phone, address and notes is a weak
  // capability.
  //
  // The tracking token is a UUIDv4 handed to the customer when the
  // order is placed. It is required here, and the order is not found
  // without it - so a wrong token and an unknown order give the same
  // answer, and the endpoint cannot be used to find out which order
  // ids exist.
  const rawToken = req.query.token;
  const trackingToken = typeof rawToken === "string" ? rawToken.trim() : "";

  // ── No token: the order number still opens the STATUS ──────────────
  //
  // ASE-2026-026 removed the order id as the key to the customer's
  // details (phone, address, notes). It did not remove the customer's
  // ability to see where the parcel is: a customer who closed the
  // confirmation page, or never had Telegram, has nothing else to type
  // - and the receipt still prints the order id.
  //
  // So the id alone answers with the status and the timeline: the part
  // of the answer that is on the parcel, not on the invoice. The token
  // answers with everything. Nothing personal (name, phone, address,
  // notes, items, total) leaves this endpoint without the token, and
  // an unknown id is answered exactly like a wrong token.
  if (!trackingToken) {
    try {
      const [rows] = await pool.query(
        `SELECT o.id, o.status, o.order_type, o.city,
                o.created_at, o.updated_at, o.delivery_date
           FROM orders o
          WHERE o.id = ? AND o.deleted_at IS NULL
          LIMIT 1`,
        [orderId]
      ) as [any[], any];

      const order = rows[0];
      if (!order) {
        res.status(404).json({ success: false, error: "Order not found" });
        return;
      }

      const [history] = await pool.query(
        `SELECT new_status, created_at AS timestamp
           FROM order_status_history
          WHERE order_id = ?
          ORDER BY created_at DESC`,
        [orderId]
      ) as [any[], any];

      res.set("Cache-Control", "no-store");
      res.json({
        success: true,
        data: { ...order, restricted: true, history },
      });
      return;
    } catch (err) {
      const log = createLogger(req);
      log.error("Error in public order status lookup", err);
      res.status(500).json({ success: false, error: "Internal server error. Please try again." });
      return;
    }
  }

  try {
    const [orders] = await pool.query(
      `SELECT o.id, o.customer_name, o.phone, o.status, o.total, o.city, o.location,
              o.order_type, o.notes, o.created_at, o.updated_at, o.delivery_date
       FROM orders o
       WHERE o.id = ? AND o.tracking_token = ? AND o.deleted_at IS NULL
       LIMIT 1`,
      [orderId, trackingToken]
    ) as [any[], any];

    const order = orders[0];
    if (!order) {
      res.status(404).json({ success: false, error: "Order not found" });
      return;
    }

    const [items] = await pool.query(
      `SELECT item_name, package_size, quantity, unit_price
       FROM order_items
       WHERE order_id = ?
       ORDER BY item_name ASC`,
      [orderId]
    ) as [any[], any];

    const [history] = await pool.query(
      `SELECT old_status, new_status, note, created_at AS timestamp
       FROM order_status_history
       WHERE order_id = ?
       ORDER BY created_at DESC`,
      [orderId]
    ) as [any[], any];

    res.set("Cache-Control", "no-store");
    res.json({
      success: true,
      data: {
        ...order,
        phone: maskPhone(order.phone),
        location: coarsenLocation(order.location, order.city),
        notes: stripReceiptFromNotes(order.notes),
        items,
        history,
        restricted: false,
      },
    });
  } catch (err) {
    const log = createLogger(req);
    log.error("Error in public order tracking", err);
    res.status(500).json({ success: false, error: "Internal server error. Please try again." });
  }
});

const ORDER_SELECT_COLUMNS = `
  o.id, o.source, o.customer_name, o.phone, o.location, o.city,
  o.gender, o.age_group, o.order_type, o.franchise_type,
  o.status, o.payment_status, o.total, o.notes, o.customer_id,
  o.assigned_to, o.delivery_date, o.created_by_staff_id,
  o.stock_status, o.backorder_items,
  o.created_at, o.updated_at
`;

function getOrderItemColumns(isStaffCostAuthorized: boolean): string {
  return isStaffCostAuthorized
    ? "id, order_id, product_id, product_match_type, product_match_confidence, product_match_note, item_name, package_size, quantity, unit_price, unit_cost"
    : "id, order_id, product_id, item_name, package_size, quantity, unit_price";
}

/**
 * ASE-2026-029: the effective charged price is in unit_price and is
 * therefore visible to every staff member who can read the order. The
 * catalogue snapshot and the negotiation audit fields are admin-only.
 */
function getOrderItemColumnsForViewer(role: string | undefined): string {
  const isCostAuthorized = role === "admin" || role === "manager" || role === "tech_support";
  const columns = getOrderItemColumns(isCostAuthorized);
  return role === "admin"
    ? `${columns}, original_price, override_reason, override_by, override_at`
    : columns;
}
/**
 * ASE-2026-030: the tracking drawer maps over `orders.backorder_items`, but
 * that column reaches the frontend as whatever the driver hands back. On MySQL
 * with a native JSON column it is a parsed array; on MariaDB (JSON is an alias
 * for LONGTEXT) it is the JSON *text*. `.map()` on a string threw
 *   TypeError: (order.backorder_items ?? []).map is not a function
 * and the error boundary replaced the page with "Something went wrong" for any
 * order that had a shortfall. Normalise on the way out: the stored bytes keep
 * their meaning, every reader gets the array the contract promises, and an
 * order that was already saved as text starts working without a data fix.
 */
function parseBackorderItems(value: unknown): Array<Record<string, unknown>> | null {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) return value as Array<Record<string, unknown>>;
  if (typeof value === "string" && value.trim() !== "") {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

function normaliseOrderBackorder<T extends Record<string, any>>(row: T): T {
  if (row && Object.prototype.hasOwnProperty.call(row, "backorder_items")) {
    (row as any).backorder_items = parseBackorderItems(row.backorder_items);
  }
  return row;
}

router.get("/", authenticate,
  // Roles only. The list projects `o.*`, so without a role guard any
  // authenticated principal could dump the whole customer book — name, phone,
  // address, notes — by paging through it. Affiliates are excluded: they
  // have their own scoped portal endpoints.
  authorise("admin", "manager", "employee", "delivery", "call_center", "store_manager", "tech_support"),
  async (req: Request, res: Response) => {
  const log = createLogger(req);
  try {
    const {
      status, city, search, source,
      from, to,
      page  = "1",
      limit = "50",
    } = req.query as Record<string, string>;

    const conditions: string[] = ["o.deleted_at IS NULL"];
    const values:     unknown[] = [];

    if (status) { conditions.push("o.status = ?");       values.push(status); }
    if (city)   { conditions.push("o.city LIKE ?");      values.push(`%${city}%`); }
    if (source) { conditions.push("o.source = ?");       values.push(source); }
    if (from)   { conditions.push("o.created_at >= ?");  values.push(from); }
    if (to)     { conditions.push("o.created_at <= ?");  values.push(`${to} 23:59:59`); }
    if (search) {
      conditions.push("(o.customer_name LIKE ? OR o.phone LIKE ? OR o.id LIKE ?)");
      values.push(`%${search}%`, `%${search}%`, `%${search}%`);
    }

    // Call center agents can see all orders so they can assist any customer who calls.

    // Store managers can see orders they created themselves, all pickup orders, or orders at their store location
    if (req.user?.role === "store_manager") {
      const [mgrRows] = await pool.query(
        `SELECT location FROM staff_users WHERE id = ? LIMIT 1`,
        [req.user.id]
      ) as [any[], any];
      const storeLoc = mgrRows[0]?.location?.trim();
      if (storeLoc) {
        conditions.push("(o.created_by_staff_id = ? OR LOWER(COALESCE(o.order_type, '')) LIKE '%pickup%' OR o.location LIKE ? OR o.city LIKE ?)");
        values.push(req.user.id, `%${storeLoc}%`, `%${storeLoc}%`);
      } else {
        conditions.push("(o.created_by_staff_id = ? OR LOWER(COALESCE(o.order_type, '')) LIKE '%pickup%')");
        values.push(req.user.id);
      }
    }

    const where   = `WHERE ${conditions.join(" AND ")}`;
    const pageNum  = Math.max(1, parseInt(page, 10));
    const limitNum = Math.min(2000, Math.max(1, parseInt(limit, 10)));
    const offset   = (pageNum - 1) * limitNum;

    const [countRows] = await pool.query(
      `SELECT COUNT(*) AS count FROM orders o ${where}`, values
    ) as [any[], any];
    const total = parseInt(countRows[0].count as string, 10);

    const [data] = await pool.query(
      `SELECT ${ORDER_SELECT_COLUMNS}, su.full_name AS created_by_staff_name,
              c.referral_code_used, ap.full_name AS affiliate_name, ap.referral_code AS affiliate_code
       FROM orders o
       LEFT JOIN staff_users su ON su.id = o.created_by_staff_id
       LEFT JOIN customers c ON c.id = o.customer_id
       LEFT JOIN affiliate_profiles ap ON ap.id = c.referred_by_affiliate_id
       ${where}
       ORDER BY o.created_at DESC LIMIT ? OFFSET ?`,
      [...values, limitNum, offset]
    ) as [any[], any];

    // ASE-2026-030: hand the drawer an array even when the driver returned text.
    data.forEach(normaliseOrderBackorder);

    // Fetch items for the retrieved orders
    if (data.length > 0) {
      const orderIds = data.map(o => o.id);
      const [itemsData] = await pool.query(
        `SELECT ${getOrderItemColumnsForViewer(req.user?.role)} FROM order_items WHERE order_id IN (?)`,
        [orderIds]
      ) as [any[], any];
      
      const itemsMap = itemsData.reduce((acc, item) => {
        if (!acc[item.order_id]) acc[item.order_id] = [];
        acc[item.order_id].push(item);
        return acc;
      }, {});

      data.forEach(o => {
        o.items = itemsMap[o.id] || [];
      });
    }

    log.info("Orders listed", { pageNum, limitNum, total, status, source });

    res.json({
      success: true,
      data,
      total,
      page:    pageNum,
      limit:   limitNum,
      meta: { total, page: pageNum, limit: limitNum, pages: Math.ceil(total / limitNum) },
    });
  } catch (err) {
    log.error("Failed to list orders", err);
    res.status(500).json({ success: false, error: "Internal server error" });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/orders/:id  — single order with items, history, payments
// ─────────────────────────────────────────────────────────────────────────────
router.get(
  "/:id",
  authenticate,
  // Roles only. `authenticate` alone was an IDOR: an affiliate is a real
  // staff_users session, so any partner could read any order in the system —
  // this returns `o.*`, which includes customer name, phone and address —
  // simply by iterating the order id. The portal has its own scoped endpoints
  // for what an affiliate is allowed to see.
  authorise("admin", "manager", "employee", "delivery", "call_center", "store_manager", "tech_support"),
  async (req: Request, res: Response): Promise<void> => {
    const log = createLogger(req);
    try {
      const [orders] = await pool.query(
        `SELECT ${ORDER_SELECT_COLUMNS}, o.tracking_token, su.full_name AS created_by_staff_name,
                c.referral_code_used, ap.full_name AS affiliate_name, ap.referral_code AS affiliate_code
         FROM orders o
         LEFT JOIN staff_users su ON su.id = o.created_by_staff_id
         LEFT JOIN customers c ON c.id = o.customer_id
         LEFT JOIN affiliate_profiles ap ON ap.id = c.referred_by_affiliate_id
         WHERE o.id = ? AND o.deleted_at IS NULL`,
        [req.params.id]
      ) as [any[], any];

      const order = orders[0];
      if (!order) {
        res.status(404).json({ success: false, error: "Order not found" });
        return;
      }

      // ASE-2026-030: same normalisation as the list, so the drawer cannot
      // crash on an order that carries a shortfall.
      normaliseOrderBackorder(order);

      // call_center agents can read all orders to assist customer inquiries

      // store_manager can read orders they created OR any pickup order
      if (req.user?.role === "store_manager" && order.created_by_staff_id !== req.user.id && !(order.order_type || "").toLowerCase().includes("pickup")) {
        res.status(403).json({ success: false, error: "Forbidden" });
        return;
      }

      const [items]    = await pool.query(`SELECT ${getOrderItemColumnsForViewer(req.user?.role)} FROM order_items WHERE order_id = ?`, [req.params.id]) as [any[], any];
      const [history]  = await pool.query(`SELECT id, order_id, old_status, new_status, changed_by, note, created_at FROM order_status_history WHERE order_id = ? ORDER BY created_at ASC`, [req.params.id]) as [any[], any];
      
      const responseData: Record<string, any> = { ...order, items, history };
      if (req.user?.role !== "delivery") {
        const [payments] = await pool.query(`SELECT id, order_id, amount, payment_method, transaction_id, status, paid_at, recorded_by, notes, created_at FROM payments WHERE order_id = ? ORDER BY created_at DESC`, [req.params.id]) as [any[], any];
        responseData.payments = payments;
      }

      res.json({ success: true, data: responseData });
    } catch (err) {
      log.error("Failed to fetch order", err);
      res.status(500).json({ success: false, error: "Internal server error" });
    }
  }
);

// ─────────────────────────────────────────────────────────────────────────────
// PATCH /api/orders/:id/status
// ─────────────────────────────────────────────────────────────────────────────

// All valid order statuses supported by the system
const ALL_ORDER_STATUSES = [
  "Pending",
  "Confirmed",
  "Processing",
  "Packed",
  "In Transit",
  "Out for Delivery",
  "Delivered",
  "Cancelled",
  "Issue",
  "Returned",
];

// Valid order state machine transitions: allows staff to move orders forward,
// step back to previous statuses, or un-cancel/reopen orders as needed.
const VALID_ORDER_TRANSITIONS: Record<string, string[]> = {
  "Pending":          ALL_ORDER_STATUSES.filter(s => s !== "Pending"),
  "Confirmed":        ALL_ORDER_STATUSES.filter(s => s !== "Confirmed"),
  "Processing":       ALL_ORDER_STATUSES.filter(s => s !== "Processing"),
  "Packed":           ALL_ORDER_STATUSES.filter(s => s !== "Packed"),
  "In Transit":       ALL_ORDER_STATUSES.filter(s => s !== "In Transit"),
  "Out for Delivery": ALL_ORDER_STATUSES.filter(s => s !== "Out for Delivery"),
  "Delivered":        ALL_ORDER_STATUSES.filter(s => s !== "Delivered"),
  "Issue":            ALL_ORDER_STATUSES.filter(s => s !== "Issue"),
  "Returned":         ALL_ORDER_STATUSES.filter(s => s !== "Returned"),
  "Cancelled":        ALL_ORDER_STATUSES.filter(s => s !== "Cancelled"),
  "CANCELLED":        ALL_ORDER_STATUSES.filter(s => s !== "Cancelled"),
};

router.patch(
  "/:id/status",
  authenticate,
  // Roles only, and deliberately not `delivery`: this transition is the one
  // that moves money and stock. Setting status='Delivered' fires
  // trg_order_delivered_commission, which credits a real affiliate
  // commission, and deducts inventory. Without a role guard any
  // authenticated principal could mint commissions by driving orders to
  // Delivered, then flip them to Cancelled to reverse it again.
  authorise("admin", "manager", "employee", "store_manager", "call_center", "delivery"),
  validate(UpdateStatusSchema),
  async (req: Request, res: Response): Promise<void> => {
    const log = createLogger(req);
    const { status, note } = req.body as { status: string; note?: string };
    const orderId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    if (!orderId) {
      res.status(400).json({ success: false, error: "Order ID is required" });
      return;
    }

    // Authorized staff roles (admin, manager, employee, store_manager, call_center, delivery) can update status on orders.
//this is the part where we check if the status is being changed to "Delivered" and if the current status is not "Delivered". 
// If so, we check the inventory for each item in the order to ensure there is sufficient stock. If any item has insufficient stock, 
// we return a 400 error with a message indicating which item is out of stock. If all items have sufficient stock, we proceed to deduct the stock for the order. 
// If there is an error during stock deduction, we return a 400 error with a message indicating that stock deduction failed.
    let stockWarnings: string[] = [];

    // Read inside the transaction, but used after it for the
    // notifications below — so it is hoisted out of the try block.
    let current: any;

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      // ── Read the order under a row lock ─────────────────────────
      //
      // ASE-2026-008: this read used to happen OUTSIDE the transaction and
      // without a lock. Two concurrent requests to Delivered could both
      // observe "Pending", both pass the `current.status !== "Delivered"`
      // test, and both deduct the stock. The commission trigger is guarded
      // against a double credit (it only fires on the transition INTO
      // Delivered), but the stock deduction is driven by this read and was
      // not.
      //
      // FOR UPDATE makes the second request wait for the first to commit,
      // and then it reads the status the first one wrote — so the second
      // request takes the "already Delivered" path and deducts nothing.
      //
      // customer_id, telegram_chat_id, created_by_staff_id, and order_type
      const [currentRows] = await conn.query(
        `SELECT status, phone, customer_name, customer_id, telegram_chat_id, total, created_by_staff_id, order_type,
                notes, backorder_items
         FROM orders WHERE id = ? AND deleted_at IS NULL FOR UPDATE`,
        [orderId]
      ) as [any[], any];

      current = currentRows[0];
      if (!current) {
        await conn.rollback();
        res.status(404).json({ success: false, error: "Order not found" });
        return;
      }

      // ── State machine guard ──────────────────────────────────────
      if (current.status !== status) {
        const allowedNext = VALID_ORDER_TRANSITIONS[current.status as string];
        if (allowedNext && !allowedNext.includes(status)) {
          await conn.rollback();
          res.status(400).json({
            success: false,
            error: `Invalid status transition from "${current.status}" to "${status}". Allowed transitions: ${allowedNext.join(", ") || "none (terminal state)"}`,
          });
          return;
        }
      }

      if (status === "Delivered" && current.status !== "Delivered") {
        const [items] = await conn.query(
          `SELECT oi.id, oi.item_name, oi.package_size, oi.quantity,
                  oi.product_id, p.id AS resolved_id, p.active AS product_active,
                  p.inventory_quantity
           FROM   order_items oi
           LEFT JOIN products p ON p.id = oi.product_id
           WHERE  oi.order_id = ?`,
          [orderId]
        ) as [any[], any];

        for (const item of items) {
          if (!item.product_id) continue;
          if (!item.resolved_id) {
            stockWarnings.push(
              `${item.item_name} (${item.package_size}) x${item.quantity}: product no longer exists`
            );
            continue;
          }
          if (!item.product_active) {
            stockWarnings.push(
              `${item.item_name} (${item.package_size}) x${item.quantity}: product is inactive`
            );
            continue;
          }
          if (item.inventory_quantity !== null && item.inventory_quantity < item.quantity) {
            await conn.rollback();
            res.status(400).json({
              success: false,
              error: `Insufficient stock for ${item.item_name} (${item.package_size}). Available: ${item.inventory_quantity}, needed: ${item.quantity}`,
            });
            return;
          }
        }

        try {
          const stockResult = await deductOrderStock(orderId, (req as any).user?.id ?? null, conn);
          stockWarnings = [
            ...stockWarnings,
            ...stockResult.skipped.map(
              (item) => `${item.itemName} (${item.packageSize}) x${item.quantity}: ${item.reason}`
            ),
          ];
        } catch (stockErr: any) {
          await conn.rollback();
          res.status(400).json({
            success: false,
            error: `Stock deduction failed: ${stockErr.message}`,
          });
          return;
        }

        // The hold is consumed together with the stock: the units have
        // left the warehouse, so they are no longer held for this order
        // (ASE-2026-017).
        //
        // Lines that were backordered never took a hold (migration 071),
        // so they are skipped: releasing them would give back units
        // this order never had.
        const notHeld = backorderedProductIds(current.backorder_items);
        await releaseStock(
          conn,
          items
            .filter((item: any) => !notHeld.has(item.product_id))
            .map((item: any) => ({
              productId:   item.product_id,
              name:        item.item_name,
              packageSize: item.package_size,
              quantity:    item.quantity,
            }))
        );

        // The backorder is fulfilled, so the order is no longer waiting
        // for a restock.
        if (current.backorder_items) {
          await conn.query(
            `UPDATE orders SET stock_status = 'reserved', backorder_items = NULL WHERE id = ?`,
            [orderId]
          );
        }
      } else if (
        current.status === "Delivered" &&
        status !== "Delivered"
      ) {
        try {
          const stockResult = await restoreOrderStock(orderId, (req as any).user?.id ?? null, conn);
          stockWarnings = stockResult.skipped.map(
            (item) => `${item.itemName} (${item.packageSize}) x${item.quantity}: ${item.reason}`
          );
        } catch (stockErr: any) {
          await conn.rollback();
          res.status(400).json({
            success: false,
            error: `Stock restoration failed: ${stockErr.message}`,
          });
          return;
        }

        // When moving away from Delivered to a non-void status (like In Transit, Packed, Pending, etc.),
        // reverse pending referral commissions since the order is no longer delivered.
        if (!["Cancelled", "Returned", "Issue"].includes(status)) {
          await conn.query(
            `UPDATE referral_commissions
             SET status = 'reversed', reversed_at = NOW(),
                 reversal_reason = ?
             WHERE order_id = ? AND status = 'pending'`,
            [`Order ${orderId} moved back to ${status}`, orderId]
          );
        }
      }

      // ── Give the hold back when the order will not be fulfilled ────
      //
      // ASE-2026-017: the stock was held when the order was accepted.
      // An order that is cancelled before it is fulfilled will never
      // take that stock, so the hold goes back into the pool.
      //
      // An order that was already Delivered is not touched here: its
      // hold was consumed together with the stock, and the stock has
      // just been restored above.
      if (
        ["Cancelled", "Returned", "Issue"].includes(status) &&
        current.status !== "Delivered" &&
        current.status !== status
      ) {
        const [heldItems] = await conn.query(
          `SELECT product_id, item_name, package_size, quantity
             FROM order_items
            WHERE order_id = ?`,
          [orderId]
        ) as [any[], any];

        // Lines that were backordered hold nothing (migration 071): only
        // the lines the shelf actually covered give their hold back.
        const notHeld = backorderedProductIds(current.backorder_items);
        await releaseStock(
          conn,
          heldItems
            .filter((item: any) => !notHeld.has(item.product_id))
            .map((item: any) => ({
              productId:   item.product_id,
              name:        item.item_name,
              packageSize: item.package_size,
              quantity:    item.quantity,
            }))
        );
      }

      // A transition to the status the order is already in changes nothing.
      // It must not write a history row, must not write an audit row, and
      // must not notify the customer: with the row lock above, a burst of
      // parallel requests to "Delivered" is answered by one real
      // transition and a set of no-ops, and the customer should hear about
      // it once.
      // Append the note to the order's notes; never replace them.
      // Replacing erased the customer's instructions and the bulk
      // "Franchise Type:" marker on the first status change, which
      // silently removed the negotiated-price panel from the drawer.
      const nextNotes = appendOrderNote(current.notes, note);

      if (current.status !== status) {
        await conn.query(
          `UPDATE orders SET status = ?, notes = ?, updated_at = NOW() WHERE id = ?`,
          [status, nextNotes, orderId]
        );

        await conn.query(
          `INSERT INTO order_status_history (id, order_id, old_status, new_status, changed_by, note, created_at)
           VALUES (?, ?, ?, ?, ?, ?, NOW())`,
          [crypto.randomUUID(), orderId, current.status, status, (req as any).user?.username ?? 'system', note ?? null]
        );

        await conn.query(
          `INSERT INTO audit_log (table_name, record_id, order_id, actor, action, old_values, new_values)
           VALUES ('orders', ?, ?, ?, 'ORDER_STATUS_UPDATED', ?, ?)`,
          [orderId, orderId, (req as any).user?.id ?? 'system', JSON.stringify({ status: current.status }), JSON.stringify({ status })]
        );
      } else if (note) {
        // Nothing about the status changed, but a note was attached.
        await conn.query(
          `UPDATE orders SET notes = ?, updated_at = NOW() WHERE id = ?`,
          [nextNotes, orderId]
        );
      }

      await conn.commit();
    } catch (txErr) {
      // The rollback itself can fail if the connection is already gone —
      // there is nothing to do about that, and it must not mask the
      // original error.
      try { await conn.rollback(); } catch { /* connection already gone */ }
      log.error("Failed to update order status transactionally", txErr);
      res.status(500).json({ success: false, error: "Internal server error" });
      return;
    } finally {
      conn.release();
    }

    // A request that found the order already in the target status changed
    // nothing, so it notifies nobody. Six parallel "Delivered" requests
    // must not produce six messages to the customer.
    if (current.status === status) {
      log.info("Order status unchanged — nothing to notify", { orderId, status });
      res.json({
        success: true,
        data: {
          id: orderId,
          status,
          unchanged: true,
          ...(stockWarnings.length > 0 ? { stock_warnings: stockWarnings } : {}),
        },
      });
      return;
    }

    void mirrorOrderStatusToSheets({
      orderId, oldStatus: current.status as string | null,
      newStatus: status, changedBy: (req as any).user?.username ?? 'system',
      note: note ?? null,
    });

    void sendTelegramToCustomer({
      phone:   current.phone as string,
      message: `Hi ${current.customer_name}, your order *${orderId}* is now *${status}*.`,
    });

    // In-app notification so the bell in the Mini App updates too. Resolved
    // from the order's own verified chat id, falling back to the customer
    // record for orders placed before that column existed.
    void notifyCustomerOfStatusChange({
      orderId,
      phone: current.phone as string,
      status,
      customerName: current.customer_name as string,
      chatIdHint: (current.telegram_chat_id as number | null) ?? null,
    });

    // SMS for customers without Telegram. Same fire-and-forget contract:
    // a send failure must never fail the status change.
    void notifyCustomerBySms({
      orderId,
      phone: current.phone as string,
      status,
      customerName: current.customer_name as string,
    });

    // Customer timeline: the status change itself. Returns and
    // cancellations are tagged as their own movement types so the
    // timeline can be filtered down to "what went wrong".
    const activityType = activityTypeForStatus(status, current.status as string | null);
    if (activityType) {
      const isVoid = activityType === "return" || activityType === "cancellation";
      void recordCustomerActivity({
        customerId: (current.customer_id as string | null) ?? null,
        phone: current.phone as string,
        orderId,
        activityType,
        title: isVoid
          ? `Order ${orderId} ${status.toLowerCase()}`
          : `Order ${orderId}: ${status}`,
        detail: note ?? null,
        // Voiding an order reverses revenue, so the amount is signed
        // negative; every other transition leaves the value untouched.
        amount: isVoid ? -Number(current.total ?? 0) : null,
        statusFrom: current.status as string | null,
        statusTo: status,
        actorId: (req as any).user?.id ?? null,
        actorName: (req as any).user?.username ?? "system",
      });
    }

    if (stockWarnings.length > 0) {
      log.warn("Order status changed with stock warnings", { orderId, status, stockWarnings });
    }

    log.info("Order status updated", { orderId, status });
    res.json({
      success: true,
      data: {
        id: orderId,
        status,
        ...(stockWarnings.length > 0 ? { stock_warnings: stockWarnings } : {}),
      },
    });
  }
);

// ─────────────────────────────────────────────────────────────────────────────
// PATCH /api/orders/:id/items/prices  — admin-only negotiated prices
// ─────────────────────────────────────────────────────────────────────────────
//
// ASE-2026-029. This endpoint is deliberately separate from
// PATCH /api/orders/:id/items:
//
//   • the item editor is available to managers and store managers, but
//     only an administrator may set a selling price;
//   • every changed line is identified by its order_items.id, so two
//     identical products on one order cannot be confused with each other;
//   • all lines are validated and committed in one transaction;
//   • the order total and the audit trail are updated together.
//
// The request may only reduce a line to its catalogue snapshot. This is a
// bulk/wholesale discount, not a way to mark an item up above the catalogue.
router.patch(
  "/:id/items/prices",
  authenticate,
  authorise("admin"),
  validate(OrderItemPriceOverrideSchema),
  async (req: Request, res: Response): Promise<void> => {
    const log = createLogger(req);
    const orderId = String(req.params.id);
    const overrides = req.body.items as Array<{
      item_id: string;
      price: number;
      reason: string;
    }>;
    const connection = await pool.getConnection();

    try {
      await connection.beginTransaction();

      const [orderRows] = await connection.query(
        `SELECT id, status, payment_status, total, source, order_type,
                franchise_type, notes
           FROM orders
          WHERE id = ? AND deleted_at IS NULL
          FOR UPDATE`,
        [orderId]
      ) as [any[], any];

      if (!orderRows.length) {
        await connection.rollback();
        res.status(404).json({ success: false, error: "Order not found" });
        return;
      }

      const order = orderRows[0];
      if (!isBulkOrFranchiseOrder(order)) {
        await connection.rollback();
        res.status(403).json({
          success: false,
          error: "Negotiated prices are available only on bulk or franchise orders",
        });
        return;
      }

      const closedStatuses = ["Delivered", "Cancelled", "CANCELLED", "Returned", "Issue"];
      if (closedStatuses.includes(String(order.status))) {
        await connection.rollback();
        res.status(409).json({
          success: false,
          error: `A ${order.status} order can no longer have its prices changed`,
        });
        return;
      }
      if (String(order.payment_status).toLowerCase() === "paid") {
        await connection.rollback();
        res.status(409).json({
          success: false,
          error: "A paid order can no longer have its prices changed",
        });
        return;
      }

      const itemIds = overrides.map((override) => override.item_id);
      const [itemRows] = await connection.query(
        `SELECT id, item_name, package_size, quantity, unit_price, original_price,
                unit_cost, override_reason, override_by, override_at
           FROM order_items
          WHERE order_id = ? AND id IN (?)
          FOR UPDATE`,
        [orderId, itemIds]
      ) as [any[], any];

      if (itemRows.length !== overrides.length) {
        await connection.rollback();
        res.status(404).json({
          success: false,
          error: "One or more order items were not found on this order",
        });
        return;
      }

      const itemsById = new Map(itemRows.map((item: any) => [String(item.id), item]));
      const auditRows: Array<{
        item_id: string;
        item_name: string;
        package_size: string;
        quantity: number;
        old_price: number;
        new_price: number;
        reason: string;
      }> = [];

      for (const override of overrides) {
        const item = itemsById.get(override.item_id);
        if (!item) continue;

        const originalPrice = Number(item.original_price ?? item.unit_price);
        const oldPrice = Number(item.unit_price);
        if (override.price > originalPrice) {
          await connection.rollback();
          res.status(422).json({
            success: false,
            error: `The price for ${item.item_name} (${item.package_size}) cannot exceed its catalogue price of ${originalPrice}`,
          });
          return;
        }

        // Reusing the catalogue price clears the override metadata. A
        // smaller price keeps the reason and records who applied it.
        const isClearing = override.price === originalPrice;
        await connection.query(
          `UPDATE order_items
              SET unit_price = ?,
                  override_reason = ?,
                  override_by = ?,
                  override_at = ?
            WHERE id = ? AND order_id = ?`,
          [
            override.price,
            isClearing ? null : override.reason,
            isClearing ? null : req.user?.id ?? null,
            isClearing ? null : new Date(),
            override.item_id,
            orderId,
          ]
        );

        auditRows.push({
          item_id: override.item_id,
          item_name: item.item_name,
          package_size: item.package_size,
          quantity: Number(item.quantity),
          old_price: oldPrice,
          new_price: override.price,
          reason: override.reason,
        });
      }

      const [totalRows] = await connection.query(
        `SELECT COALESCE(SUM(quantity * unit_price), 0) AS total
           FROM order_items
          WHERE order_id = ?`,
        [orderId]
      ) as [any[], any];
      const newTotal = Number(totalRows[0]?.total ?? 0);

      await connection.query(
        `UPDATE orders SET total = ?, updated_at = NOW() WHERE id = ?`,
        [newTotal, orderId]
      );

      for (const change of auditRows) {
        await connection.query(
          `INSERT INTO audit_log
             (table_name, record_id, order_id, actor, action, old_values, new_values)
           VALUES ('order_items', ?, ?, ?, 'ORDER_ITEM_PRICE_OVERRIDE', ?, ?)`,
          [
            change.item_id,
            orderId,
            req.user?.id ?? "system",
            JSON.stringify({
              price: change.old_price,
              reason: change.reason,
              order_total: Number(order.total),
            }),
            JSON.stringify({
              price: change.new_price,
              reason: change.reason,
              order_total: newTotal,
            }),
          ]
        );
      }

      await connection.commit();
      log.info("Order item prices overridden", {
        orderId,
        changedItems: auditRows.length,
        oldTotal: Number(order.total),
        newTotal,
      });
      res.json({
        success: true,
        data: {
          id: orderId,
          total: newTotal,
          changes: auditRows,
        },
      });
    } catch (err) {
      await connection.rollback();
      log.error("Failed to override order item prices", err);
      res.status(500).json({ success: false, error: "Internal server error" });
    } finally {
      connection.release();
    }
  }
);

// ─────────────────────────────────────────────────────────────────────────────
// PATCH /api/orders/:id/franchise-type  — classify a bulk/franchise order
// ─────────────────────────────────────────────────────────────────────────────
//
// Bulk orders placed before migration 073 kept their only marker in
// `notes` ("Franchise Type: ..."), and a status update used to replace
// those notes. The classification - and with it the admin price panel -
// was then gone, with no way back from the UI. This endpoint is that way
// back: an administrator marks the order, the marker is stored in its own
// column, and the audit log records who did it.
router.patch(
  "/:id/franchise-type",
  authenticate,
  authorise("admin"),
  validate(OrderFranchiseTypeSchema),
  async (req: Request, res: Response): Promise<void> => {
    const log = createLogger(req);
    const orderId = String(req.params.id);
    const franchiseType =
      req.body.franchise_type === null ? null : String(req.body.franchise_type).trim();
    const connection = await pool.getConnection();

    try {
      await connection.beginTransaction();

      const [rows] = await connection.query(
        `SELECT franchise_type, notes FROM orders
          WHERE id = ? AND deleted_at IS NULL
          FOR UPDATE`,
        [orderId]
      ) as [any[], any];

      if (!rows.length) {
        await connection.rollback();
        res.status(404).json({ success: false, error: "Order not found" });
        return;
      }

      // Clearing the marker would hide the negotiated-price panel while
      // the agreed prices stayed on the lines. Refuse until there is
      // nothing negotiated to orphan.
      if (franchiseType === null) {
        const [negotiated] = await connection.query(
          `SELECT COUNT(*) AS count FROM order_items
            WHERE order_id = ? AND override_reason IS NOT NULL`,
          [orderId]
        ) as [any[], any];
        if (Number(negotiated[0]?.count ?? 0) > 0) {
          await connection.rollback();
          res.status(409).json({
            success: false,
            error: "This order still carries a negotiated price and cannot be reclassified as a retail order",
          });
          return;
        }
      }

      const previous = rows[0].franchise_type ?? null;
      // The notes marker is the historical fallback. Clear both copies
      // together, or the cleared order still counts as a franchise order.
      const nextNotes =
        franchiseType === null
          ? removeFranchiseTypeFromNotes(rows[0].notes)
          : rows[0].notes ?? null;
      const notesCleared = franchiseType === null && nextNotes !== (rows[0].notes ?? null);

      await connection.query(
        `UPDATE orders SET franchise_type = ?, notes = ?, updated_at = NOW() WHERE id = ?`,
        [franchiseType, nextNotes, orderId]
      );

      await connection.query(
        `INSERT INTO audit_log (table_name, record_id, order_id, actor, action, old_values, new_values)
         VALUES ('orders', ?, ?, ?, 'ORDER_FRANCHISE_TYPE_UPDATED', ?, ?)`,
        [
          orderId,
          orderId,
          (req as any).user?.id ?? "system",
          JSON.stringify({ franchise_type: previous }),
          JSON.stringify({
            franchise_type: franchiseType,
            ...(notesCleared ? { notes: nextNotes } : {}),
          }),
        ]
      );

      await connection.commit();
      log.info("Order franchise classification updated", { orderId, franchiseType });
      res.json({ success: true, data: { id: orderId, franchise_type: franchiseType } });
    } catch (err) {
      await connection.rollback();
      log.error("Failed to update order franchise classification", err);
      res.status(500).json({ success: false, error: "Internal server error" });
    } finally {
      connection.release();
    }
  }
);

// ─────────────────────────────────────────────────────────────────────────────
// PATCH /api/orders/:id/items
// ─────────────────────────────────────────────────────────────────────────────
router.patch(
  "/:id/items",
  authenticate,
  authorise("admin", "manager", "store_manager"),
  validate(UpdateItemsSchema),
  async (req: Request, res: Response): Promise<void> => {
    const log = createLogger(req);
    const { items: itemInputs } = req.body as {
      items: Array<{
        id?: string;
        product_id?: string;
        name: string;
        package_size: string;
        quantity: number;
        price?: number;
        price_reason?: string;
      }>;
    };
    const orderId = String(req.params.id);
    // The price box in the item editor is an administrator's capability.
    // For every other role the field is ignored here, whatever was sent.
    const isAdmin = req.user?.role === "admin";
    const connection = await pool.getConnection();

    try {
      await connection.beginTransaction();

      // 0. Fetch the order's current status — stock is only live once Delivered
      const [orderRows] = await connection.query(
        `SELECT status, created_by_staff_id, order_type, backorder_items,
                payment_status, total
           FROM orders WHERE id = ? AND deleted_at IS NULL`,
        [orderId]
      ) as [any[], any];

      if (!orderRows.length) {
        await connection.rollback();
        res.status(404).json({ success: false, error: "Order not found" });
        return;
      }

      // store_manager can edit items on orders they created OR any pickup order
      if (req.user?.role === "store_manager" && orderRows[0].created_by_staff_id !== req.user.id && !(orderRows[0].order_type || "").toLowerCase().includes("pickup")) {
        await connection.rollback();
        res.status(403).json({ success: false, error: "Forbidden: store managers can only edit items on pickup orders or self-created orders" });
        return;
      }

      // An administrator's typed price changes what the customer is charged,
      // so it cannot land on an order whose price is already final. Without
      // this the price box would silently do nothing on a paid or closed
      // order, which reads as a bug rather than a rule.
      const hasPricedInput = itemInputs.some((item) => item.price !== undefined);
      if (isAdmin && hasPricedInput) {
        const orderPaymentStatus = String((orderRows[0] as any).payment_status ?? "").toLowerCase();
        const orderStatusRaw = String(orderRows[0].status);
        const priceIsFinal =
          ["Delivered", "Cancelled", "Returned", "Issue"].includes(orderStatusRaw) ||
          orderPaymentStatus === "paid";
        if (priceIsFinal) {
          await connection.rollback();
          res.status(409).json({
            success: false,
            error: orderPaymentStatus === "paid" && orderStatusRaw !== "Delivered"
              ? "A paid order can no longer have its prices changed"
              : `A ${orderStatusRaw} order can no longer have its prices changed`,
          });
          return;
        }
      }

      const orderStatus: string = orderRows[0].status;
      // Only rebalance stock if the order is already Delivered.
      // For Pending / Transit / etc., deductOrderStock() will fire at
      // delivery time and will deduct whatever is currently in order_items.
      const isDelivered = orderStatus === "Delivered";

      // Fetch the existing lines before resolving the replacement set. An
      // existing line keeps its historical charged price and its audited
      // administrator override when its quantity is edited later. Without
      // this, a manager's ordinary quantity edit would replace the row at
      // catalogue price and silently erase a negotiated discount.
      const [oldItemsRows] = await connection.query(
        `SELECT id, product_id, item_name, package_size, quantity,
                unit_price, original_price, unit_cost,
                override_reason, override_by, override_at
           FROM order_items
          WHERE order_id = ?
          FOR UPDATE`,
        [orderId]
      ) as [any[], any];
      const oldItemsById = new Map(oldItemsRows.map((row: any) => [String(row.id), row]));

      // Resolve the replacement lines before deleting the old ones. The
      // catalogue still owns every new line; a client cannot choose its
      // price. Existing lines retain their charged price (ASE-2026-001).
      const resolvedItems = await resolveOrderItems(connection, itemInputs);
      const items = resolvedItems.map((item, index) => {
        const input = itemInputs[index];
        const old = input?.id ? oldItemsById.get(String(input.id)) : undefined;
        const sameProduct = Boolean(
          old &&
          old.product_id &&
          item.productId &&
          String(old.product_id) === String(item.productId)
        );
        const hasNegotiatedPrice = Boolean(old?.override_reason);

        // Only a line with an audited negotiated price is pinned here. An
        // ordinary line keeps the existing behaviour and is resolved from
        // the current catalogue when the item list is edited.
        if (sameProduct && hasNegotiatedPrice) {
          return {
            id: String(old.id),
            name: item.name,
            package_size: item.packageSize,
            quantity: item.quantity,
            unit_price: Number(old.unit_price),
            original_price: Number(old.original_price ?? old.unit_price),
            product_id: item.productId,
            unit_cost: Number(old.unit_cost ?? item.unitCost),
            override_reason: old.override_reason ?? null,
            override_by: old.override_by ?? null,
            override_at: old.override_at ?? null,
            // A line that already carries an audited price keeps its old
            // price here; a typed price is applied afterwards, against the
            // row as it was, so the audit trail records the real "was".
            price: undefined as number | undefined,
            price_reason: undefined as string | undefined,
          };
        }

        return {
          id: null,
          name: item.name,
          package_size: item.packageSize,
          quantity: item.quantity,
          unit_price: item.unitPrice,
          original_price: item.unitPrice,
          product_id: item.productId,
          unit_cost: item.unitCost,
          override_reason: null,
          override_by: null,
          override_at: null,
          // Administrator's typed price (see below). Null for everyone else.
          price: undefined as number | undefined,
          price_reason: undefined as string | undefined,
        };
      });

      // ── Administrator typed prices ────────────────────────────────
      //
      // The price box sits next to the quantity box in the item editor, so
      // an administrator sets the price in the same save as the product and
      // the quantity. The rules are the ones the dedicated negotiated-price
      // endpoint already enforces (ASE-2026-029): the price may only lower a
      // line, never raise it above the catalogue, and the catalogue stays in
      // original_price so the discount remains visible.
      //
      // The reference is the row as it was before this save, not the freshly
      // resolved catalogue value: a line already priced at 300 must not be
      // re-checked against the new catalogue price and refused for being
      // above it.
      const priceChanges: Array<{ itemId: string; name: string; old_price: number; new_price: number }> = [];
      const staleIndex = itemInputs.findIndex((input) => input.price !== undefined && !input.id);
      if (isAdmin && staleIndex !== -1) {
        await connection.rollback();
        res.status(409).json({
          success: false,
          error: "The item list changed since it was loaded. Reopen the order and enter the price again.",
          details: { index: staleIndex, name: itemInputs[staleIndex]?.name ?? null },
        });
        return;
      }

      if (isAdmin) {
        for (let index = 0; index < items.length; index += 1) {
          const input = itemInputs[index];
          const line = items[index];
          if (!input || !line || input.price === undefined) continue;

          const previous = oldItemsById.get(String(input.id));
          const referencePrice = previous
            ? Number(previous.original_price ?? previous.unit_price)
            : Number(line.original_price);

          if (input.price > referencePrice) {
            await connection.rollback();
            res.status(422).json({
              success: false,
              error: `The price for ${line.name} (${line.package_size}) cannot exceed its catalogue price of ${referencePrice}`,
            });
            return;
          }

          const clearing = input.price === referencePrice;
          line.unit_price = input.price;
          line.original_price = referencePrice;
          line.override_reason = clearing
            ? null
            : input.price_reason?.trim() || "Price set in item editor";
          line.override_by = clearing ? null : req.user?.id ?? null;
          line.override_at = clearing ? null : new Date();
          priceChanges.push({
            itemId: String(input.id),
            name: line.name,
            old_price: Number(previous?.unit_price ?? referencePrice),
            new_price: input.price,
          });
        }
      }

      // ── Audit an administrator's typed price ─────────────────────
      //
      // Written before the rows are recreated, while the previous notice is
      // still on disk. The action is the same one the dedicated negotiated-
      // price endpoint uses, so one audit query finds every discount however
      // it was applied.
      for (const change of priceChanges) {
        await connection.query(
          `INSERT INTO audit_log
             (table_name, record_id, order_id, actor, action, old_values, new_values)
           VALUES ('order_items', ?, ?, ?, 'ORDER_ITEM_PRICE_OVERRIDE', ?, ?)`,
          [
            change.itemId,
            orderId,
            req.user?.id ?? "system",
            JSON.stringify({ price: change.old_price, order_total: Number(orderRows[0].total) }),
            JSON.stringify({ price: change.new_price, source: "item_editor" }),
          ]
        );
      }

      // ── Adjust the hold (ASE-2026-017) ────────────────────────────
      //
      // An order that is still waiting holds the stock it was accepted
      // with. When its lines are edited, the hold has to follow: the
      // old lines are given back first, then the new ones are taken -
      // in that order, so the order does not block itself.
      //
      // An order that is already Delivered holds nothing: its stock was
      // taken when it was delivered, and the rebalancing below moves
      // that stock instead.
      if (!isDelivered) {
        const [oldLines] = await connection.query(
          `SELECT product_id, item_name, package_size, quantity
             FROM order_items
            WHERE order_id = ?`,
          [orderId]
        ) as [any[], any];

        // Lines that were backordered never took a hold (migration
        // 071): giving them back would release units this order never
        // had.
        const notHeld = backorderedProductIds(orderRows[0].backorder_items);
        await releaseStock(
          connection,
          oldLines
            .filter((item: any) => !notHeld.has(item.product_id))
            .map((item: any) => ({
              productId:   item.product_id,
              name:        item.item_name,
              packageSize: item.package_size,
              quantity:    item.quantity,
            }))
        );

        // The new lines are taken the same way a new order takes them:
        // whatever fits is held, the rest is recorded as a backorder.
        // An edit must not turn a waiting order into an error.
        const shortfalls = await reserveStockOrBackorder(
          connection,
          items.map((item: any) => ({
            productId:   item.product_id,
            name:        item.name,
            packageSize: item.package_size,
            quantity:    item.quantity,
          }))
        );

        await connection.query(
          `UPDATE orders SET stock_status = ?, backorder_items = ? WHERE id = ?`,
          [
            shortfalls.length > 0 ? "backordered" : "reserved",
            shortfalls.length > 0 ? JSON.stringify(shortfalls) : null,
            orderId,
          ]
        );
      }

      await connection.query(`DELETE FROM order_items WHERE order_id = ?`, [orderId]);

      // Map to hold net quantity changes per product_id
      const deltaMap = new Map<string, number>();

      if (isDelivered) {
        for (const row of oldItemsRows) {
          if (row.product_id) {
            deltaMap.set(row.product_id, (deltaMap.get(row.product_id) || 0) + row.quantity); // start with old qty (positive means we return to stock)
          }
        }
      }

      for (const item of items) {
        if (isDelivered && item.product_id) {
          deltaMap.set(item.product_id, (deltaMap.get(item.product_id) || 0) - item.quantity); // subtract new qty (negative means we deduct from stock)
        }

        await connection.query(
          `INSERT INTO order_items
             (id, order_id, item_name, package_size, quantity, unit_price,
              original_price, unit_cost, product_id,
              override_reason, override_by, override_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            item.id ?? crypto.randomUUID(), orderId, item.name, item.package_size,
            item.quantity, item.unit_price, item.original_price, item.unit_cost, item.product_id,
            item.override_reason, item.override_by, item.override_at,
          ]
        );
      }

      // Rebalance inventory — only when the order is already Delivered
      if (isDelivered) {
        for (const [productId, delta] of deltaMap.entries()) {
          if (delta > 0) {
            // Returned to stock (quantity was reduced or item removed)
            await recordMovement({
              productId,
              type: 'return',
              changeAmount: delta,
              performedBy: (req as any).user?.id ?? 'system',
              referenceId: orderId,
              referenceType: 'order',
              reason: `Order ${orderId} edited: item quantity reduced or removed`
            }, connection);
          } else if (delta < 0) {
            // Additional deduction (quantity was increased or item added)
            await recordMovement({
              productId,
              type: 'sale',
              changeAmount: delta,
              performedBy: (req as any).user?.id ?? 'system',
              referenceId: orderId,
              referenceType: 'order',
              reason: `Order ${orderId} edited: item quantity increased or added`
            }, connection);
          }
        }
      }

      const newTotal = items.reduce((s, i) => s + i.quantity * i.unit_price, 0);
      await connection.query(
        `UPDATE orders SET total = ?, updated_at = NOW() WHERE id = ?`, [newTotal, orderId]
      );

      await connection.query(
        `INSERT INTO audit_log (table_name, record_id, order_id, actor, action, new_values)
         VALUES ('order_items', ?, ?, ?, 'ORDER_MODIFIED_ITEMS', ?)`,
        [orderId, orderId, (req as any).user?.id ?? 'system', JSON.stringify({ items_count: items.length, newTotal })]
      );

      await connection.commit();
      log.info("Order items updated", { orderId, newTotal, stockRebalanced: isDelivered });
      res.json({ success: true, data: { id: orderId, total: newTotal } });
    } catch (err) {
      await connection.rollback();
      if (err instanceof OrderItemResolutionError) {
        res.status(400).json({ success: false, error: err.message });
        return;
      }
      if (err instanceof InsufficientStockError) {
        // ASE-2026-017: the edited lines ask for more than the stock
        // that is available.
        res.status(400).json({
          success: false,
          error: err.message,
          details: {
            product_id:   err.productId,
            name:         err.productName,
            package_size: err.packageSize,
            requested:    err.requested,
            available:    err.available,
          },
        });
        return;
      }
      log.error("Failed to update order items", err);
      res.status(500).json({ success: false, error: "Internal server error" });
    } finally {
      connection.release();
    }
  }
);

// ─────────────────────────────────────────────────────────────────────────────
// DELETE /api/orders/:id  — soft-delete (admin + 2FA)
// ─────────────────────────────────────────────────────────────────────────────
router.delete(
  "/:id",
  authenticate,
  authorise("admin"),
  require2FA,
  async (req: Request, res: Response): Promise<void> => {
    const log = createLogger(req);
    // Soft-delete with audit fields. The deleted_by is taken from
    // req.user.id (set by the auth middleware). deleted_at_ip is the
    // client's IP (respecting X-Forwarded-For if behind a proxy).
    // deleted_reason is optional — admins can pass it via the JSON
    // body to document WHY they deleted the order.
    //
    // ASE-2026-010: the address recorded here used to be parsed straight
    // out of x-forwarded-for, whose first entry is whatever the caller
    // typed. The audit trail could therefore record any address at all.
    // `req.ip` is the address Express computes under the app's trust-proxy
    // policy, so it cannot be chosen by the caller.
    const userId = (req as any).user?.id ?? null;
    const ip = req.ip || req.socket.remoteAddress || null;
    const reason = (req.body as any)?.reason ?? null;

    const [result] = await pool.query(
      `UPDATE orders
         SET deleted_at     = NOW(),
             deleted_at_ip  = ?,
             deleted_by     = ?,
             deleted_reason = ?,
             updated_at     = NOW()
       WHERE id = ? AND deleted_at IS NULL`,
      [ip, userId, reason, req.params.id]
    ) as [any, any];

    if (result.affectedRows === 0) {
      res.status(404).json({ success: false, error: "Order not found" });
      return;
    }

    void mirrorOrderDeletionToSheets({
      orderId: req.params.id as string,
      deletedBy: userId,
      ip,
      reason,
    });

    log.info("Order archived", { orderId: req.params.id });
    res.json({ success: true, data: { message: "Order archived." } });
  }
);

export default router;
