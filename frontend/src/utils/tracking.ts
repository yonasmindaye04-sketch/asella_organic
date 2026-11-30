/**
 * frontend/src/utils/tracking.ts
 * Asella Organic — The tracking token of an order (ASE-2026-026)
 *
 * The public tracking endpoint needs a tracking token: a UUIDv4 that the
 * customer receives when the order is placed. The order id alone is not
 * enough - it is printed on a receipt and written into chat messages, so
 * it cannot be the key to somebody else's address.
 *
 * The token is kept in this browser, under the order id, so that a
 * customer who placed the order here can come back and track it without
 * keeping the letter. Anyone else needs the link from the confirmation.
 */

const TOKEN_PREFIX = "asella_tracking_";

function key(orderId: string): string {
  return `${TOKEN_PREFIX}${orderId}`;
}

/** Remember the tracking token of an order in this browser. */
export function saveTrackingToken(orderId: string, token: string): void {
  if (typeof window === 'undefined' || !orderId || !token) return;
  try {
    window.localStorage.setItem(key(orderId), token);
  } catch {
    // A browser that refuses to store anything is not a reason to lose
    // the order; the confirmation link still carries the token.
  }
}

/** The tracking token of an order, if this browser has it. */
export function readTrackingToken(orderId: string): string | null {
  if (typeof window === 'undefined' || !orderId) return null;
  try {
    return window.localStorage.getItem(key(orderId));
  } catch {
    return null;
  }
}

/** The link a customer uses to track an order. */
export function trackingLink(orderId: string, token: string): string {
  return `/track/${encodeURIComponent(orderId)}?token=${encodeURIComponent(token)}`;
}
