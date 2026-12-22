/**
 * backend/tests/unit/order-routing.test.ts
 * Asella Organic — order routing tests
 *
 * The rule: a delivery in Addis Ababa goes to the delivery group; a
 * delivery to another region or abroad, and any franchise order, goes to
 * the admin for manual processing and stops there.
 *
 * See backend/src/lib/orderRouting.ts.
 */

import { describe, it, expect, jest, beforeEach, afterEach } from "@jest/globals";
import {
  ADDIS_ABABA_MATCHERS,
  classifyOrderDestination,
  isAbroadCity,
  isAddisAbabaCity,
  franchiseTypeFromNotes,
  isBulkOrFranchiseOrder,
  isFranchiseOrder,
  isRegionalCity,
  normalizeCityName,
  notifyOrderDestination,
  routeOrderNotifications,
  type OrderNotificationSenders,
} from "../../src/lib/orderRouting.js";

/** Records what was sent where. */
function recorders() {
  const calls: { channel: string; label?: string }[] = [];
  const senders: OrderNotificationSenders = {
    deliveryGroup() {
      calls.push({ channel: "delivery_group" });
    },
    adminAlert(_order, label) {
      calls.push({ channel: "admin_alert", label });
    },
    adminFranchise() {
      calls.push({ channel: "admin_franchise" });
    },
  };
  return { calls, senders };
}

describe("normalizeCityName", () => {
  it("lower-cases and collapses whitespace", () => {
    expect(normalizeCityName("  Addis   Ababa ")).toBe("addis ababa");
  });

  it("copes with a missing city", () => {
    expect(normalizeCityName(undefined)).toBe("");
    expect(normalizeCityName(null)).toBe("");
    expect(normalizeCityName(42)).toBe("");
  });
});

describe("isAddisAbabaCity", () => {
  it("accepts the city and its sub-cities", () => {
    for (const city of ["Addis Ababa", "addis abeba", "Bole", "Yeka", "Akaki", "Finfinne"]) {
      expect(isAddisAbabaCity(city)).toBe(true);
    }
  });

  it("rejects the other regions and abroad", () => {
    expect(isAddisAbabaCity("Other Regions")).toBe(false);
    expect(isAddisAbabaCity("Abroad")).toBe(false);
    expect(isAddisAbabaCity("Adama")).toBe(false);
  });

  it("rejects an empty city", () => {
    expect(isAddisAbabaCity("")).toBe(false);
    expect(isAddisAbabaCity(undefined)).toBe(false);
  });

  it("knows its own matchers", () => {
    expect(ADDIS_ABABA_MATCHERS.length).toBeGreaterThan(0);
  });
});

describe("isAbroadCity", () => {
  it("accepts abroad", () => {
    expect(isAbroadCity("Abroad")).toBe(true);
    expect(isAbroadCity("abroad")).toBe(true);
  });

  it("rejects the domestic regions", () => {
    expect(isAbroadCity("Addis Ababa")).toBe(false);
    expect(isAbroadCity("Other Regions")).toBe(false);
  });
});

describe("franchiseTypeFromNotes", () => {
  it("reads the value from the legacy line", () => {
    expect(
      franchiseTypeFromNotes("Franchise Type: Distributor\nCall after 5pm")
    ).toBe("Distributor");
  });

  it("is case-insensitive and trims the value", () => {
    expect(franchiseTypeFromNotes("franchise type:   Pharmacy  ")).toBe("Pharmacy");
  });

  it("returns null when the marker has no value", () => {
    expect(franchiseTypeFromNotes("Franchise Type:\nDeliver later")).toBeNull();
    expect(franchiseTypeFromNotes("Franchise Type:   ")).toBeNull();
    expect(franchiseTypeFromNotes(undefined)).toBeNull();
  });
});

describe("isBulkOrFranchiseOrder", () => {
  it("trusts the stored franchise_type even when the notes are gone", () => {
    expect(
      isBulkOrFranchiseOrder({
        franchise_type: "Distributor",
        notes: "[Status → In Transit by staff]",
      })
    ).toBe(true);
  });

  it("keeps accepting the historical markers", () => {
    expect(isBulkOrFranchiseOrder({ notes: "Franchise Type: Pharmacy" })).toBe(true);
    expect(isBulkOrFranchiseOrder({ source: "Franchise_DB" })).toBe(true);
    expect(isBulkOrFranchiseOrder({ order_type: "bulk" })).toBe(true);
  });

  it("still refuses a retail order", () => {
    expect(
      isBulkOrFranchiseOrder({
        source: "website",
        order_type: "pickup",
        franchise_type: null,
        notes: "ordinary retail order",
      })
    ).toBe(false);
  });

  it("routes an order classified after creation to the admin", () => {
    expect(
      classifyOrderDestination({
        city: "Addis Ababa",
        order_type: "delivery",
        franchise_type: "Retail Store",
      })
    ).toEqual({ kind: "admin_franchise" });
  });
});

describe("isFranchiseOrder", () => {
  it("recognises the franchise marker in the notes", () => {
    expect(isFranchiseOrder("Franchise Type: East")).toBe(true);
  });

  it("ignores ordinary notes", () => {
    expect(isFranchiseOrder("please deliver after 3pm")).toBe(false);
    expect(isFranchiseOrder(undefined)).toBe(false);
  });
});

describe("classifyOrderDestination", () => {
  it("routes an Addis Ababa delivery to the delivery group", () => {
    expect(
      classifyOrderDestination({ city: "Addis Ababa", order_type: "delivery" })
    ).toEqual({ kind: "delivery_group" });
  });

  it("routes a regional delivery to the admin, not to the group", () => {
    expect(
      classifyOrderDestination({ city: "Other Regions", order_type: "delivery" })
    ).toEqual({ kind: "admin_alert", label: "Other Region Delivery Order" });
  });

  it("routes an abroad delivery to the admin", () => {
    expect(
      classifyOrderDestination({ city: "Abroad", order_type: "delivery" })
    ).toEqual({ kind: "admin_alert", label: "Abroad Order" });
  });

  it("routes a regional pickup to the admin", () => {
    expect(
      classifyOrderDestination({ city: "Other Regions", order_type: "pickup" })
    ).toEqual({ kind: "admin_alert", label: "Other Region Order" });
  });

  it("announces nothing for a pickup in Addis Ababa", () => {
    expect(
      classifyOrderDestination({ city: "Addis Ababa", order_type: "pickup" })
    ).toEqual({ kind: "none" });
  });

  it("sends a franchise order to the admin whatever the city", () => {
    expect(
      classifyOrderDestination({
        city: "Addis Ababa",
        order_type: "delivery",
        notes: "Franchise Type: East",
      })
    ).toEqual({ kind: "admin_franchise" });
  });
});

describe("classifyOrderDestination (city spellings)", () => {
  it("routes an Addis neighbourhood delivery to the group", () => {
    for (const city of ["Kality", "Ayat", "Megenagna", "Summit", "Hana Mariam", "22"]) {
      expect(classifyOrderDestination({ city, order_type: "delivery" })).toEqual({
        kind: "delivery_group",
      });
    }
  });

  it("still routes a regional town delivery to the admin", () => {
    for (const city of ["Asella", "Hawassa", "Adama", "Bahir Dar"]) {
      expect(classifyOrderDestination({ city, order_type: "delivery" })).toEqual({
        kind: "admin_alert",
        label: "Other Region Delivery Order",
      });
    }
  });

  it("accepts padded and upper-case order types", () => {
    expect(classifyOrderDestination({ city: "Addis Ababa", order_type: " DELIVERY " })).toEqual({
      kind: "delivery_group",
    });
  });

  it("keeps a counter sale quiet", () => {
    expect(classifyOrderDestination({ city: "Addis Ababa", order_type: "Phone" })).toEqual({
      kind: "none",
    });
  });

  it("sends a delivery with no city to the group rather than nowhere", () => {
    expect(classifyOrderDestination({ city: "", order_type: "delivery" })).toEqual({
      kind: "delivery_group",
    });
  });
});

describe("isRegionalCity", () => {
  it("recognises the other-regions choices and towns", () => {
    for (const city of ["Other Regions", "other regions", "Abroad", "Asella", "Hawassa"]) {
      expect(isRegionalCity(city)).toBe(true);
    }
  });

  it("keeps Addis neighbourhoods with the delivery team", () => {
    for (const city of ["Addis Ababa", "Kality", "Ayat", "Bole", ""]) {
      expect(isRegionalCity(city)).toBe(false);
    }
  });
});

describe("notifyOrderDestination", () => {
  it("uses exactly one channel", () => {
    const { calls, senders } = recorders();
    const order = { id: "ORD-1", city: "Other Regions", order_type: "delivery" };

    notifyOrderDestination(
      order,
      classifyOrderDestination({ city: order.city, order_type: order.order_type }),
      senders
    );

    expect(calls).toEqual([{ channel: "admin_alert", label: "Other Region Delivery Order" }]);
    expect(calls.some((c) => c.channel === "delivery_group")).toBe(false);
  });

  it("sends an Addis Ababa delivery to the group and nowhere else", () => {
    const { calls, senders } = recorders();
    const order = { id: "ORD-2", city: "Addis Ababa", order_type: "delivery" };

    notifyOrderDestination(
      order,
      classifyOrderDestination({ city: order.city, order_type: order.order_type }),
      senders
    );

    expect(calls).toEqual([{ channel: "delivery_group" }]);
  });

  it("says nothing for a pickup in Addis Ababa", () => {
    const { calls, senders } = recorders();
    const order = { id: "ORD-3", city: "Addis Ababa", order_type: "pickup" };

    notifyOrderDestination(
      order,
      classifyOrderDestination({ city: order.city, order_type: order.order_type }),
      senders
    );

    expect(calls).toEqual([]);
  });
});

describe("routeOrderNotifications", () => {
  it("never sends a regional order to the delivery group", () => {
    const { calls, senders } = recorders();

    const destination = routeOrderNotifications(
      { id: "ORD-4", city: "Other Regions", order_type: "delivery" },
      senders
    );

    expect(destination.kind).toBe("admin_alert");
    expect(calls).toHaveLength(1);
    expect(calls[0].channel).toBe("admin_alert");
  });

  it("never sends an abroad order to the delivery group", () => {
    const { calls, senders } = recorders();

    routeOrderNotifications(
      { id: "ORD-5", city: "Abroad", order_type: "delivery" },
      senders
    );

    expect(calls.map((c) => c.channel)).toEqual(["admin_alert"]);
  });

  it("sends an Addis Ababa delivery to the group", () => {
    const { calls, senders } = recorders();

    routeOrderNotifications(
      { id: "ORD-6", city: "Addis Ababa", order_type: "delivery" },
      senders
    );

    expect(calls.map((c) => c.channel)).toEqual(["delivery_group"]);
  });
});

describe("routeOrderNotifications (default deliveryGroup sender)", () => {
  const originalFetch = globalThis.fetch;
  const originalToken = process.env.TELEGRAM_BOT_TOKEN;
  const originalAdmin = process.env.TELEGRAM_ADMIN_CHAT_ID;
  const originalGroup = process.env.TELEGRAM_DELIVERY_GROUP_ID;

  const mockFetch = jest.fn() as unknown as jest.MockedFunction<(...args: any[]) => any>;

  const flushPromises = () => new Promise<void>((resolve) => setImmediate(resolve));

  beforeEach(() => {
    mockFetch.mockReset();
    (globalThis as any).fetch = mockFetch;
    process.env.TELEGRAM_BOT_TOKEN = "test-bot-token-for-routing-tests";
    process.env.TELEGRAM_ADMIN_CHAT_ID = "111";
    process.env.TELEGRAM_DELIVERY_GROUP_ID = "-100123";
  });

  afterEach(() => {
    (globalThis as any).fetch = originalFetch;
    process.env.TELEGRAM_BOT_TOKEN = originalToken;
    process.env.TELEGRAM_ADMIN_CHAT_ID = originalAdmin;
    process.env.TELEGRAM_DELIVERY_GROUP_ID = originalGroup;
  });

  it("does not send an admin alert when the delivery group post succeeds", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, result: { message_id: 500 } }),
    });

    routeOrderNotifications({
      id: "ORD-OK",
      city: "Addis Ababa",
      order_type: "delivery",
      items: [],
    });
    await flushPromises();

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.chat_id).toBe("-100123");
  });

  it("sends an admin alert with the formatted failure reason and migrate_to_chat_id when group post fails", async () => {
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    mockFetch
      .mockResolvedValueOnce({
        ok: false,
        status: 400,
        json: async () => ({
          ok: false,
          error_code: 400,
          description: "Bad Request: group chat was upgraded to a supergroup chat",
          parameters: { migrate_to_chat_id: -100999888 },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ ok: true, result: { message_id: 501 } }),
      });

    routeOrderNotifications({
      id: "ORD-FAIL",
      customer_name: "Rahel",
      city: "Addis Ababa",
      location: "6 kilo",
      order_type: "delivery",
      items: [{ name: "Kerebe Oil", package_size: "30ml", quantity: 1, unit_price: 1500 }],
      total: 1500,
    });
    await flushPromises();
    errorSpy.mockRestore();

    expect(mockFetch).toHaveBeenCalledTimes(2);
    const alertBody = JSON.parse(mockFetch.mock.calls[1][1].body);
    expect(alertBody.chat_id).toBe("111");
    expect(alertBody.text).toContain("Delivery Group Message Failed");
    expect(alertBody.text).toContain("HTTP 400");
    expect(alertBody.text).toContain("upgraded to a supergroup chat");
    expect(alertBody.text).toContain("migrate\\_to\\_chat\\_id: -100999888");
    expect(alertBody.text).toContain("Delivery group broadcast failed after retries");
  });

  it("does not send a failure alert when TELEGRAM_DELIVERY_GROUP_ID is blank or whitespace", async () => {
    process.env.TELEGRAM_DELIVERY_GROUP_ID = "   ";
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    routeOrderNotifications({
      id: "ORD-NO-GROUP",
      city: "Addis Ababa",
      order_type: "delivery",
      items: [],
    });
    await flushPromises();
    warnSpy.mockRestore();
    errorSpy.mockRestore();

    expect(mockFetch).not.toHaveBeenCalled();
  });
});
