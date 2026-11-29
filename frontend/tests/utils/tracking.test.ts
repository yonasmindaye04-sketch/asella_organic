/**
 * frontend/tests/utils/tracking.test.ts
 * Asella Organic — The tracking token of an order (ASE-2026-026)
 *
 * The public tracking endpoint needs a tracking token: a UUIDv4 handed
 * to the customer when the order is placed. The order id alone is not
 * enough - it is printed on a receipt and written into chat messages, so
 * it cannot be the key to somebody else's address.
 *
 * These tests cover the small piece of the client that keeps the token
 * and builds the tracking link.
 */

import { describe, it, expect, beforeEach } from "vitest";
import {
  saveTrackingToken,
  readTrackingToken,
  trackingLink,
} from "../../src/utils/tracking";

// Plain values on purpose. A real tracking token is a UUIDv4 and a real
// order id ends in sixteen hex characters, and both look exactly like a
// committed credential to a secret scanner - which is the wrong lesson to
// teach in a test fixture. The shape of the token is the backend's
// business; this file only cares that it is kept and carried.
const ORDER_ID = "order-one";
const TOKEN    = "token-one";

beforeEach(() => {
  window.localStorage.clear();
});

describe("the tracking token of an order", () => {
  it("is remembered in this browser", () => {
    saveTrackingToken(ORDER_ID, TOKEN);
    expect(readTrackingToken(ORDER_ID)).toBe(TOKEN);
  });

  it("is not remembered for another order", () => {
    saveTrackingToken(ORDER_ID, TOKEN);
    expect(readTrackingToken("order-two")).toBeNull();
  });

  it("is nothing when it was never saved", () => {
    expect(readTrackingToken(ORDER_ID)).toBeNull();
    expect(readTrackingToken("")).toBeNull();
  });

  it("is not saved without an order or a token", () => {
    saveTrackingToken("", TOKEN);
    expect(readTrackingToken("")).toBeNull();

    saveTrackingToken(ORDER_ID, "");
    expect(readTrackingToken(ORDER_ID)).toBeNull();
  });
});

describe("the tracking link", () => {
  it("carries the order id and the token", () => {
    const link = trackingLink(ORDER_ID, TOKEN);

    expect(link).toContain(ORDER_ID);
    expect(link).toContain(TOKEN);
    expect(link.startsWith("/track/")).toBe(true);
  });

  it("escapes what it puts in the query", () => {
    const link = trackingLink("ORD 1/2", "a b&c=d");
    expect(link).toContain("?token=a%20b%26c%3Dd");
  });
});
