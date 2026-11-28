/**
 * frontend/src/utils/stock.ts
 *
 * How the catalogue answers "how much is on hand?".
 *
 * The public catalogue does not carry the exact quantity — that is a
 * business figure and it belongs to the staff. It carries `in_stock`
 * instead: whether the item can be bought right now.
 *
 * A member of staff gets both, so the UI has to cope with either:
 * `stockLevel()` returns the exact number when the caller has it and
 * null when the catalogue only answered with the boolean.
 */

export interface StockLike {
  inventory_quantity?: number | null;
  in_stock?: boolean | null;
}

/** Whether the item can be bought right now. */
export function isInStock(item: StockLike | null | undefined): boolean {
  if (!item) return false;
  if (typeof item.in_stock === 'boolean') return item.in_stock;
  return Number(item.inventory_quantity ?? 0) > 0;
}

/**
 * The exact quantity on hand, or null when the caller was not given it.
 *
 * null means "we are not allowed to know", not "there is none" — do not
 * use it to decide that an item is unavailable.
 */
export function stockLevel(item: StockLike | null | undefined): number | null {
  if (!item) return null;
  if (item.inventory_quantity === undefined || item.inventory_quantity === null) {
    return null;
  }
  return Number(item.inventory_quantity);
}
