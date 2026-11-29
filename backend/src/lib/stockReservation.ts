/**
 * src/lib/stockReservation.ts
 * Holding stock for an order that has been accepted (ASE-2026-017)
 *
 * ── The problem ────────────────────────────────────────────────────────────
 *
 * An order was checked against the stock only when it was marked
 * "Delivered". Until then the stock on hand was free for everybody: two
 * orders for the same five jars of honey were both accepted, the shop
 * window said the honey was in stock, and the second order failed at
 * fulfilment - long after the customer had paid for it.
 *
 * ── The hold ───────────────────────────────────────────────────────────────
 *
 * The stock is held when the order is accepted and taken when it is
 * fulfilled. products.reserved_quantity is the total of the holds, so
 * the stock a new order may claim is:
 *
 *     inventory_quantity - reserved_quantity
 *
 * The hold is taken with ONE conditional UPDATE:
 *
 *     UPDATE products
 *        SET reserved_quantity = reserved_quantity + ?
 *      WHERE id = ?
 *        AND (inventory_quantity - reserved_quantity) >= ?
 *
 * The condition and the increment are one statement, so two orders that
 * race for the same last units cannot both win. The second one waits
 * for the row lock, reads the reserved quantity the first one wrote,
 * and fails the condition. That is what makes the hold safe without a
 * table of holds and without a second round trip.
 *
 * ── What a hold is not ─────────────────────────────────────────────────────
 *
 * A hold is not a movement of stock. Nothing leaves the warehouse when
 * an order is placed, the ledger in inventory_movements stays the record
 * of what really moved, and the inventory guard trigger
 * (trg_prevent_direct_stock_update) is not involved: it watches
 * inventory_quantity, and a hold does not change it.
 *
 * The hold is released when the order is delivered - the stock leaves
 * then, and the hold is consumed with it - or when the order is
 * cancelled before it is fulfilled. An order whose items are edited
 * while it is still waiting has its hold adjusted to match.
 *
 * Orders that were accepted before this migration hold nothing. Their
 * holds are zero, so cancelling them returns nothing to the pool:
 * nothing was taken out of it in the first place.
 */

import type { PoolConnection } from "mysql2/promise";

export interface ReservationLine {
  /** The catalogue row the line points at, when there is one. */
  productId: string | null;
  name: string;
  packageSize: string;
  quantity: number;
}

/**
 * The order asks for more than the stock that is available.
 *
 * A separate error type so the route can answer 400 with the item and
 * the numbers, instead of a generic failure.
 */
export class InsufficientStockError extends Error {
  constructor(
    public readonly productId: string,
    public readonly productName: string,
    public readonly packageSize: string,
    public readonly requested: number,
    public readonly available: number,
  ) {
    super(
      `Insufficient stock for ${productName} (${packageSize}). ` +
      `Available: ${available}, needed: ${requested}.`
    );
    this.name = "InsufficientStockError";
  }
}

type Queryable = Pick<PoolConnection, "query">;

/**
 * The lines of an order, totalled per product.
 *
 * An order may name the same product twice (two lines, the same
 * variant), and the hold must cover both.
 */
function totalsByProduct(
  lines: ReservationLine[]
): Map<string, { name: string; packageSize: string; quantity: number }> {
  const totals = new Map<string, { name: string; packageSize: string; quantity: number }>();

  for (const line of lines) {
    if (!line.productId || line.quantity <= 0) continue;
    const existing = totals.get(line.productId);
    if (existing) {
      existing.quantity += line.quantity;
    } else {
      totals.set(line.productId, {
        name: line.name,
        packageSize: line.packageSize,
        quantity: line.quantity,
      });
    }
  }

  return totals;
}

/**
 * Hold the stock for the lines of an order.
 *
 * Throws InsufficientStockError when the stock is not available. The
 * caller is inside a transaction, so a throw rolls the whole order
 * back - no order, no hold.
 */
export async function reserveStock(
  conn: Queryable,
  lines: ReservationLine[]
): Promise<void> {
  for (const [productId, line] of totalsByProduct(lines)) {
    const [result] = await conn.query(
      `UPDATE products
          SET reserved_quantity = reserved_quantity + ?
        WHERE id = ?
          AND (inventory_quantity - reserved_quantity) >= ?`,
      [line.quantity, productId, line.quantity]
    ) as [any, any];

    if (!result || result.affectedRows === 0) {
      // Either the stock is gone or another order took it while this one
      // was being written. Read the numbers so the customer is told what
      // is actually available.
      const [rows] = await conn.query(
        `SELECT name, package_size, inventory_quantity, reserved_quantity
           FROM products
          WHERE id = ?
          LIMIT 1`,
        [productId]
      ) as [any[], any];

      const row = rows[0];
      const available = row
        ? Number(row.inventory_quantity ?? 0) - Number(row.reserved_quantity ?? 0)
        : 0;

      throw new InsufficientStockError(
        productId,
        row?.name ?? line.name,
        row?.package_size ?? line.packageSize,
        line.quantity,
        available
      );
    }
  }
}

/**
 * Give the hold back.
 *
 * Used when the order will not be fulfilled (it is cancelled) and when
 * the lines of an order that is still waiting are edited.
 *
 * GREATEST(..., 0) keeps the counter at zero for orders that were
 * accepted before holds existed: they never took a hold, so there is
 * nothing to give back.
 */
export async function releaseStock(
  conn: Queryable,
  lines: ReservationLine[]
): Promise<void> {
  for (const [productId, line] of totalsByProduct(lines)) {
    await conn.query(
      `UPDATE products
          SET reserved_quantity = GREATEST(reserved_quantity - ?, 0)
        WHERE id = ?`,
      [line.quantity, productId]
    );
  }
}
