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
 * Try to hold the stock for one product.
 *
 * True when the conditional UPDATE took the units. False means the
 * stock is not there (or another order took it while this one was being
 * written); readAvailable() then says how much is left, so the caller
 * can refuse the order or record what is missing.
 */
async function tryHold(
  conn: Queryable,
  productId: string,
  quantity: number
): Promise<boolean> {
  const [result] = await conn.query(
    `UPDATE products
        SET reserved_quantity = reserved_quantity + ?
      WHERE id = ?
        AND (inventory_quantity - reserved_quantity) >= ?`,
    [quantity, productId, quantity]
  ) as [any, any];

  return Boolean(result && result.affectedRows);
}

/** What the shelf really has left for a product, and how it is named. */
async function readAvailable(
  conn: Queryable,
  productId: string
): Promise<{ name?: string; packageSize?: string; available: number }> {
  const [rows] = await conn.query(
    `SELECT name, package_size, inventory_quantity, reserved_quantity
       FROM products
      WHERE id = ?
      LIMIT 1`,
    [productId]
  ) as [any[], any];

  const row = rows[0];
  return {
    name: row?.name,
    packageSize: row?.package_size,
    available: row
      ? Math.max(
          Number(row.inventory_quantity ?? 0) - Number(row.reserved_quantity ?? 0),
          0
        )
      : 0,
  };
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
    if (await tryHold(conn, productId, line.quantity)) continue;

    // Either the stock is gone or another order took it while this one
    // was being written. Read the numbers so the customer is told what
    // is actually available.
    const stock = await readAvailable(conn, productId);
    throw new InsufficientStockError(
      productId,
      stock.name ?? line.name,
      stock.packageSize ?? line.packageSize,
      line.quantity,
      stock.available
    );
  }
}

/**
 * The product ids an order is still waiting for.
 *
 * orders.backorder_items records the lines the shelf could not cover
 * (migration 071). Those lines hold nothing, so giving the hold back
 * must skip them: releasing units a backorder never took would make
 * stock appear that another order is still holding.
 */
export function backorderedProductIds(backorderItems: unknown): Set<string> {
  let parsed: unknown = backorderItems;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return new Set();
    }
  }
  if (!Array.isArray(parsed)) return new Set();

  return new Set(
    parsed
      .map((item) =>
        item && typeof item === "object"
          ? (item as { product_id?: unknown }).product_id
          : undefined
      )
      .filter((id): id is string => typeof id === "string" && id.length > 0)
  );
}

/** A line the order asked for that the shelf could not cover. */
export interface StockShortfall {
  product_id: string;
  name: string;
  package_size: string;
  requested: number;
  available: number;
}

/**
 * Hold whatever stock is there, and report what is not (backorder).
 *
 * Used when a customer places an order: an empty shelf should not lose
 * the sale, so the order is accepted anyway. The lines that could be
 * held ARE held - they are not given back - and the caller records the
 * returned shortfalls on the order so the shop knows what to restock
 * and the customer knows what is delayed.
 */
export async function reserveStockOrBackorder(
  conn: Queryable,
  lines: ReservationLine[]
): Promise<StockShortfall[]> {
  const shortfalls: StockShortfall[] = [];

  for (const [productId, line] of totalsByProduct(lines)) {
    if (await tryHold(conn, productId, line.quantity)) continue;

    const stock = await readAvailable(conn, productId);
    shortfalls.push({
      product_id: productId,
      name: stock.name ?? line.name,
      package_size: stock.packageSize ?? line.packageSize,
      requested: line.quantity,
      available: stock.available,
    });
  }

  return shortfalls;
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
