/**
 * frontend/tests/components/OrderTracking.test.tsx
 * Tests source filter labels and badge rendering
 */

import { screen, waitFor, fireEvent, renderWithProviders, within } from "../utils/renderWithProviders";
import { vi, describe, it, expect, beforeEach } from "vitest";
import { MemoryRouter } from "react-router-dom";
import OrderTracking from "../../src/pages/OrderTracking";
import { api } from "../../src/services/api";

vi.mock("../../src/services/api", () => ({
  api: {
    get: vi.fn(),
    patch: vi.fn(),
  },
}));

const mockApi = api as any;

const MOCK_ORDERS = [
  { id: "ORD-001", customer_name: "Abebe G",  phone: "+251911", city: "Addis", source: "website",   order_type: "Online",    status: "Pending",   total: "1150.00", created_at: new Date().toISOString() },
  { id: "ORD-002", customer_name: "Tigist A",  phone: "+251922", city: "Addis", source: "telegram",  order_type: "Online",    status: "Delivered", total: "650.00",  created_at: new Date().toISOString() },
  { id: "ORD-003", customer_name: "Dawit B",   phone: "+251933", city: "Adama", source: "instagram", order_type: "Online",    status: "Processing",total: "420.00",  created_at: new Date().toISOString() },
  { id: "ORD-004", customer_name: "Franchise", phone: "+251944", city: "Addis", source: "website",   order_type: "Franchise", status: "Pending",   total: "5000.00", created_at: new Date().toISOString() },
];

function renderOrderTracking(role?: string) {
  return renderWithProviders(
    <MemoryRouter>
      <OrderTracking />
    </MemoryRouter>,
    role
      ? { preloadedState: { auth: { user: { role }, isAuthenticated: true } } as never }
      : undefined
  );
}

/**
 * Read one counter from the stats bar.
 *
 * The bar and the sidebar both render bare numbers, so an unscoped
 * getByText("4") matches two elements and the assertion fails on which
 * one it happens to pick. Scoping to the stat cell that owns the label
 * makes the assertion specific.
 */
function statCount(label: string): HTMLElement {
  // Scope to the stats bar: "Pending" also appears in the status filter
  // dropdown and as a badge on each order row.
  const labelEl = within(statsBar()).getByText(label);
  const cell = labelEl.parentElement;
  if (!cell) throw new Error(`No stat cell found for "${label}"`);
  const value = Array.from(cell.children).find(
    (child) => child instanceof HTMLElement && child.classList.contains("text-[23px]"),
  );
  if (!value) throw new Error(`No stat value found for "${label}"`);
  return value as HTMLElement;
}

/** The stats bar container (holds one counter cell per order status). */
function statsBar(): HTMLElement {
  const cell = screen.getByText("All Orders").closest("div.flex-1");
  const bar = cell?.parentElement;
  if (!bar) throw new Error("Stats bar not found");
  return bar as HTMLElement;
}

/**
 * Calls that asked for the order book.
 *
 * The dashboard chrome (the sidebar's Pending badge) also calls
 * /api/orders, so these assertions look at the paged order-book URLs
 * that OrderTracking itself issues.
 */
function orderListCalls(): string[] {
  return mockApi.get.mock.calls
    .map((call: unknown[]) => String(call[0]))
    .filter((url: string) => url.includes("/api/orders?page="));
}

describe("OrderTracking — source filter & badges", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.get.mockResolvedValue({ success: true, data: MOCK_ORDERS, meta: { pages: 1, total: MOCK_ORDERS.length, page: 1, limit: 100 } });
  });

  it("renders all 4 orders on load", async () => {
    renderOrderTracking();
    await waitFor(() => {
      expect(screen.getByText("Abebe G")).toBeInTheDocument();
      expect(screen.getByText("Tigist A")).toBeInTheDocument();
      expect(screen.getByText("Dawit B")).toBeInTheDocument();
      expect(screen.getByText("Franchise", { selector: "strong" })).toBeInTheDocument();
    });
  });

  it("shows human-readable source badges", async () => {
    renderOrderTracking();
    await waitFor(() => {
      expect(screen.getAllByText("Website").length).toBeGreaterThanOrEqual(1);
      expect(screen.getByText("Telegram")).toBeInTheDocument();
      expect(screen.getByText("Instagram")).toBeInTheDocument();
    });
  });

  it("franchise order_type shows Franchise badge regardless of source", async () => {
    renderOrderTracking();
    await waitFor(() => {
      expect(screen.getByText("Franchise")).toBeInTheDocument();
    });
  });

  it("website filter only shows non-franchise website orders", async () => {
    renderOrderTracking();
    await waitFor(() => screen.getByText("Abebe G"));

    const sourceSelect = screen.getByDisplayValue("All Sources");
    fireEvent.change(sourceSelect, { target: { value: "website" } });

    await waitFor(() => {
      expect(screen.getByText("Abebe G")).toBeInTheDocument();
      expect(screen.queryByText("Tigist A")).not.toBeInTheDocument();
      expect(screen.queryByText("Dawit B")).not.toBeInTheDocument();
      // Franchise order (order_type=Franchise) should NOT appear under website filter
      expect(screen.queryByText("Franchise", { selector: "strong" })).not.toBeInTheDocument();
    });
  });

  it("Franchise filter shows franchise orders", async () => {
    renderOrderTracking();
    await waitFor(() => screen.getByText("Abebe G"));

    const sourceSelect = screen.getByDisplayValue("All Sources");
    fireEvent.change(sourceSelect, { target: { value: "_franchise" } });

    await waitFor(() => {
      // Only the franchise order should appear
      expect(screen.queryByText("Abebe G")).not.toBeInTheDocument();
      expect(screen.queryByText("Tigist A")).not.toBeInTheDocument();
    });
  });

  it("telegram filter shows only telegram orders", async () => {
    renderOrderTracking();
    await waitFor(() => screen.getByText("Tigist A"));

    const sourceSelect = screen.getByDisplayValue("All Sources");
    fireEvent.change(sourceSelect, { target: { value: "telegram" } });

    await waitFor(() => {
      expect(screen.getByText("Tigist A")).toBeInTheDocument();
      expect(screen.queryByText("Abebe G")).not.toBeInTheDocument();
    });
  });

  it("search filter works across id, name, and phone", async () => {
    renderOrderTracking();
    await waitFor(() => screen.getByText("Abebe G"));

    const searchInput = screen.getByPlaceholderText(/Order ID, customer, phone/i);
    fireEvent.change(searchInput, { target: { value: "Tigist" } });

    await waitFor(() => {
      expect(screen.getByText("Tigist A")).toBeInTheDocument();
      expect(screen.queryByText("Abebe G")).not.toBeInTheDocument();
    });
  });

  it("status counter bar shows correct totals", async () => {
    renderOrderTracking();
    await waitFor(() => {
      // 4 total orders
      expect(statCount("All Orders")).toHaveTextContent("4");
      // 2 Pending (ORD-001 and ORD-004)
      expect(statCount("Pending")).toHaveTextContent("2");
    });
  });

  it("shows error message on API failure", async () => {
    mockApi.get.mockRejectedValue({ message: "Network error" });
    renderOrderTracking();
    await waitFor(() => {
      expect(screen.getByText(/Network error/i)).toBeInTheDocument();
    });
  });
});

describe("OrderTracking — order loading", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.get.mockResolvedValue({
      success: true,
      data: MOCK_ORDERS,
      meta: { pages: 1, total: MOCK_ORDERS.length, page: 1, limit: 2000 },
    });
  });

  it("loads the order book with a single request instead of one per page", async () => {
    renderOrderTracking();
    await waitFor(() => expect(screen.getByText("Abebe G")).toBeInTheDocument());

    // The whole order book is fetched in one call. The old implementation
    // fanned out one request per 100 rows, so a large order book meant a
    // burst of cross-origin requests every time the page was opened.
    const orderCalls = orderListCalls();
    expect(orderCalls).toHaveLength(1);
    expect(orderCalls[0]).toContain("limit=2000");
  });

  it("keeps the orders that loaded when one page fails", async () => {
    // Two pages: the first succeeds, the second rejects the way a dropped
    // connection does. The orders from the first page must still be shown
    // instead of the whole table being replaced by an error.
    mockApi.get.mockImplementation((url: string) => {
      if (url.includes("page=2")) {
        return Promise.reject(new Error("Could not reach the server. Check your internet connection and try again."));
      }
      return Promise.resolve({
        success: true,
        data: MOCK_ORDERS,
        meta: { pages: 2, total: 5, page: 1, limit: 2000 },
      });
    });

    renderOrderTracking();

    await waitFor(() => {
      expect(screen.getByText("Abebe G")).toBeInTheDocument();
    });
    expect(screen.getByText("Tigist A")).toBeInTheDocument();

    // The failure is reported, but the page is still usable.
    await waitFor(() => {
      expect(screen.getByText(/could not be loaded/i)).toBeInTheDocument();
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// ASE-2026-029 — administrator-only negotiated prices
// ─────────────────────────────────────────────────────────────────────────────

describe("OrderTracking — negotiated prices (admin only)", () => {
  const FRANCHISE_ORDER = {
    id: "ORD-004",
    customer_name: "Franchise",
    phone: "+251944",
    city: "Addis",
    source: "website",
    order_type: "Franchise",
    status: "Pending",
    total: 800,
    notes: "Franchise Type: Cosmetics Store",
    created_at: new Date().toISOString(),
    items: [
      {
        id: "ITEM-001",
        item_name: "Moringa Powder",
        package_size: "500g",
        quantity: 1,
        unit_price: 800,
        original_price: 800,
        override_reason: null,
      },
    ],
  };

  const RETAIL_ORDER = {
    ...FRANCHISE_ORDER,
    id: "ORD-001",
    customer_name: "Abebe G",
    source: "website",
    order_type: "Online",
    notes: "ordinary retail order",
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.get.mockImplementation((url: string) => {
      if (url.includes("/api/orders/ORD-004")) {
        return Promise.resolve({ success: true, data: FRANCHISE_ORDER });
      }
      if (url.includes("/api/orders/ORD-001")) {
        return Promise.resolve({ success: true, data: RETAIL_ORDER });
      }
      return Promise.resolve({
        success: true,
        data: MOCK_ORDERS,
        meta: { pages: 1, total: MOCK_ORDERS.length, page: 1, limit: 2000 },
      });
    });
    mockApi.patch.mockResolvedValue({
      success: true,
      data: { id: "ORD-004", total: 700, changes: [] },
    });
  });

  async function openFranchiseDrawer() {
    renderOrderTracking("admin");
    await waitFor(() => expect(screen.getByText("Franchise", { selector: "strong" })).toBeInTheDocument());
    fireEvent.click(screen.getByText("Franchise", { selector: "strong" }));
    await waitFor(() => expect(screen.getByText("Negotiated Prices (Admin Only)")).toBeInTheDocument());
  }

  it("shows the negotiated price panel to an admin on a franchise order", async () => {
    await openFranchiseDrawer();

    const priceInput = screen.getByLabelText("Negotiated price for Moringa Powder");
    expect(priceInput).toBeInTheDocument();
    expect(screen.getByLabelText("Negotiated price reason for Moringa Powder")).toBeInTheDocument();
  });

  it("sends the new price, the reason and the line id to the admin endpoint", async () => {
    await openFranchiseDrawer();

    fireEvent.change(screen.getByLabelText("Negotiated price for Moringa Powder"), {
      target: { value: "700" },
    });
    fireEvent.change(screen.getByLabelText("Negotiated price reason for Moringa Powder"), {
      target: { value: "Volume discount" },
    });
    fireEvent.click(screen.getByRole("button", { name: /save negotiated prices/i }));

    await waitFor(() => {
      const call = mockApi.patch.mock.calls.find(
        (c: unknown[]) => c[0] === "/api/orders/ORD-004/items/prices"
      );
      expect(call).toBeDefined();
      expect(call?.[1]).toEqual({
        items: [
          { item_id: "ITEM-001", price: 700, reason: "Volume discount" },
        ],
      });
    });
  });

  it("refuses to save a negotiated price without a reason", async () => {
    const alertSpy = vi.spyOn(window, "alert").mockImplementation(() => {});
    await openFranchiseDrawer();

    fireEvent.change(screen.getByLabelText("Negotiated price for Moringa Powder"), {
      target: { value: "700" },
    });
    fireEvent.click(screen.getByRole("button", { name: /save negotiated prices/i }));

    expect(alertSpy).toHaveBeenCalledWith(expect.stringMatching(/reason is required/i));
    expect(
      mockApi.patch.mock.calls.some((c: unknown[]) => c[0] === "/api/orders/ORD-004/items/prices")
    ).toBe(false);
    alertSpy.mockRestore();
  });

  it("refuses to save a negotiated price above the catalogue price", async () => {
    const alertSpy = vi.spyOn(window, "alert").mockImplementation(() => {});
    await openFranchiseDrawer();

    fireEvent.change(screen.getByLabelText("Negotiated price for Moringa Powder"), {
      target: { value: "900" },
    });
    fireEvent.change(screen.getByLabelText("Negotiated price reason for Moringa Powder"), {
      target: { value: "Too high" },
    });
    fireEvent.click(screen.getByRole("button", { name: /save negotiated prices/i }));

    expect(alertSpy).toHaveBeenCalledWith(expect.stringMatching(/cannot exceed the catalogue price/i));
    expect(
      mockApi.patch.mock.calls.some((c: unknown[]) => c[0] === "/api/orders/ORD-004/items/prices")
    ).toBe(false);
    alertSpy.mockRestore();
  });

  it("does not show the negotiated price panel to a manager", async () => {
    renderOrderTracking("manager");
    await waitFor(() => expect(screen.getByText("Franchise", { selector: "strong" })).toBeInTheDocument());
    fireEvent.click(screen.getByText("Franchise", { selector: "strong" }));

    await waitFor(() => {
      expect(screen.getByText("Moringa Powder")).toBeInTheDocument();
    });
    expect(screen.queryByText("Negotiated Prices (Admin Only)")).not.toBeInTheDocument();
  });

  it("does not show the negotiated price panel on a retail order", async () => {
    renderOrderTracking("admin");
    await waitFor(() => expect(screen.getByText("Abebe G")).toBeInTheDocument());
    fireEvent.click(screen.getByText("Abebe G"));

    await waitFor(() => {
      expect(screen.getByText("Moringa Powder")).toBeInTheDocument();
    });
    expect(screen.queryByText("Negotiated Prices (Admin Only)")).not.toBeInTheDocument();
  });

  it("refuses a blank price instead of saving the line as free", async () => {
    const alertSpy = vi.spyOn(window, "alert").mockImplementation(() => {});
    await openFranchiseDrawer();

    // A reason without a price used to be submitted as price 0, because
    // Number('') is 0 and the server accepted 0.
    fireEvent.change(screen.getByLabelText("Negotiated price reason for Moringa Powder"), {
      target: { value: "Volume discount" },
    });
    fireEvent.click(screen.getByRole("button", { name: /save negotiated prices/i }));

    expect(alertSpy).toHaveBeenCalledWith(expect.stringMatching(/greater than 0/i));
    expect(
      mockApi.patch.mock.calls.some((c: unknown[]) => c[0] === "/api/orders/ORD-004/items/prices")
    ).toBe(false);
    alertSpy.mockRestore();
  });

  it("shows why a delivered order cannot be repriced", async () => {
    mockApi.get.mockImplementation((url: string) => {
      if (url.includes("/api/orders/ORD-004")) {
        return Promise.resolve({ success: true, data: { ...FRANCHISE_ORDER, status: "Delivered" } });
      }
      return Promise.resolve({
        success: true,
        data: MOCK_ORDERS,
        meta: { pages: 1, total: MOCK_ORDERS.length, page: 1, limit: 2000 },
      });
    });

    await openFranchiseDrawer();

    expect(screen.getByText(/prices are final/i)).toBeInTheDocument();
    expect(screen.getByLabelText("Negotiated price for Moringa Powder")).toBeDisabled();
    expect(screen.getByLabelText("Negotiated price reason for Moringa Powder")).toBeDisabled();
    expect(screen.queryByRole("button", { name: /save negotiated prices/i })).not.toBeInTheDocument();
  });

  it("shows why a paid order cannot be repriced", async () => {
    mockApi.get.mockImplementation((url: string) => {
      if (url.includes("/api/orders/ORD-004")) {
        return Promise.resolve({
          success: true,
          data: { ...FRANCHISE_ORDER, payment_status: "Paid" },
        });
      }
      return Promise.resolve({
        success: true,
        data: MOCK_ORDERS,
        meta: { pages: 1, total: MOCK_ORDERS.length, page: 1, limit: 2000 },
      });
    });

    await openFranchiseDrawer();

    expect(screen.getByText(/order is paid; its prices are final/i)).toBeInTheDocument();
    expect(screen.getByLabelText("Negotiated price for Moringa Powder")).toBeDisabled();
    expect(screen.queryByRole("button", { name: /save negotiated prices/i })).not.toBeInTheDocument();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Repairing a bulk order whose notes marker was erased (migration 073)
// ─────────────────────────────────────────────────────────────────────────────

describe("OrderTracking — bulk/franchise classification (admin)", () => {
  const CLASSIFIED_BULK_ORDER = {
    id: "ORD-005",
    customer_name: "Classified Bulk",
    phone: "+251955",
    city: "Addis",
    source: "other",
    order_type: "pickup",
    status: "Processing",
    total: 800,
    // The status update replaced the notes, so the old marker is gone.
    notes: "[Status → Processing by staff]",
    franchise_type: "Distributor",
    created_at: new Date().toISOString(),
    items: [
      {
        id: "ITEM-005",
        item_name: "Moringa Powder",
        package_size: "500g",
        quantity: 1,
        unit_price: 800,
        original_price: 800,
        override_reason: null,
      },
    ],
  };

  const RETAIL_TO_CLASSIFY = {
    id: "ORD-006",
    customer_name: "Retail To Classify",
    phone: "+251966",
    city: "Addis",
    source: "website",
    order_type: "pickup",
    status: "Pending",
    total: 800,
    notes: "ordinary retail order",
    franchise_type: null as string | null,
    created_at: new Date().toISOString(),
    items: [
      {
        id: "ITEM-006",
        item_name: "Moringa Powder",
        package_size: "500g",
        quantity: 1,
        unit_price: 800,
        original_price: 800,
        override_reason: null,
      },
    ],
  };

  let classifiedAs: string | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    classifiedAs = null;

    mockApi.get.mockImplementation((url: string) => {
      if (url.includes("/api/orders/ORD-005")) {
        return Promise.resolve({ success: true, data: CLASSIFIED_BULK_ORDER });
      }
      if (url.includes("/api/orders/ORD-006")) {
        return Promise.resolve({
          success: true,
          data: { ...RETAIL_TO_CLASSIFY, franchise_type: classifiedAs },
        });
      }
      return Promise.resolve({
        success: true,
        data: [CLASSIFIED_BULK_ORDER, RETAIL_TO_CLASSIFY],
        meta: { pages: 1, total: 2, page: 1, limit: 2000 },
      });
    });

    mockApi.patch.mockImplementation((url: string, body: any) => {
      if (url.endsWith("/franchise-type")) {
        classifiedAs = body.franchise_type;
      }
      return Promise.resolve({ success: true, data: { id: "ORD-006", total: 700, changes: [] } });
    });
  });

  it("shows the price panel from franchise_type even when the notes marker is gone", async () => {
    renderOrderTracking("admin");
    await waitFor(() => expect(screen.getByText("Classified Bulk")).toBeInTheDocument());
    fireEvent.click(screen.getByText("Classified Bulk"));

    await waitFor(() => {
      expect(screen.getByText("Negotiated Prices (Admin Only)")).toBeInTheDocument();
    });
  });

  it("lets an administrator classify a retail order and reveals the price panel", async () => {
    renderOrderTracking("admin");
    await waitFor(() => expect(screen.getByText("Retail To Classify")).toBeInTheDocument());
    fireEvent.click(screen.getByText("Retail To Classify"));

    const openButton = await screen.findByRole("button", { name: /bulk or franchise order/i });
    expect(screen.queryByText("Negotiated Prices (Admin Only)")).not.toBeInTheDocument();
    fireEvent.click(openButton);

    fireEvent.change(screen.getByLabelText("Franchise type"), { target: { value: "Pharmacy" } });
    fireEvent.click(screen.getByRole("button", { name: /^classify$/i }));

    await waitFor(() => {
      const call = mockApi.patch.mock.calls.find(
        (c: unknown[]) => c[0] === "/api/orders/ORD-006/franchise-type"
      );
      expect(call?.[1]).toEqual({ franchise_type: "Pharmacy" });
    });

    await waitFor(() => {
      expect(screen.getByText("Negotiated Prices (Admin Only)")).toBeInTheDocument();
    });
  });

  it("shows the server's refusal and keeps the price panel closed", async () => {
    const alertSpy = vi.spyOn(window, "alert").mockImplementation(() => {});
    mockApi.patch.mockImplementation((url: string) => {
      if (url.endsWith("/franchise-type")) {
        return Promise.resolve({
          success: false,
          error: "This order still carries a negotiated price",
        });
      }
      return Promise.resolve({ success: true, data: {} });
    });

    renderOrderTracking("admin");
    await waitFor(() => expect(screen.getByText("Retail To Classify")).toBeInTheDocument());
    fireEvent.click(screen.getByText("Retail To Classify"));

    fireEvent.click(await screen.findByRole("button", { name: /bulk or franchise order/i }));
    fireEvent.change(screen.getByLabelText("Franchise type"), { target: { value: "Pharmacy" } });
    fireEvent.click(screen.getByRole("button", { name: /^classify$/i }));

    await waitFor(() => {
      expect(alertSpy).toHaveBeenCalledWith("This order still carries a negotiated price");
    });
    expect(screen.queryByText("Negotiated Prices (Admin Only)")).not.toBeInTheDocument();
    alertSpy.mockRestore();
  });

  it("does not offer the repair control to a manager", async () => {
    renderOrderTracking("manager");
    await waitFor(() => expect(screen.getByText("Retail To Classify")).toBeInTheDocument());
    fireEvent.click(screen.getByText("Retail To Classify"));

    await waitFor(() => {
      expect(screen.getByText("ordinary retail order")).toBeInTheDocument();
    });
    expect(screen.queryByRole("button", { name: /bulk or franchise order/i })).not.toBeInTheDocument();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// ASE-2026-030 — backorder lines arrive as text from MariaDB
// ─────────────────────────────────────────────────────────────────────────────

describe("OrderTracking — backorder lines (ASE-2026-030)", () => {
  const BACKORDER_ORDER = {
    id: "ORD-009",
    customer_name: "Shortfall",
    phone: "+251955",
    city: "Addis",
    source: "website",
    order_type: "Franchise",
    status: "Pending",
    total: 2400,
    notes: "Franchise Type: Cosmetics Store",
    created_at: new Date().toISOString(),
    stock_status: "backordered",
    // MariaDB stores JSON as LONGTEXT and the driver returns the raw text.
    // This string is exactly what used to throw inside the drawer.
    backorder_items: JSON.stringify([
      { name: "Coffee", package_size: "500g", requested: 3, available: 0 },
    ]),
    items: [
      {
        id: "ITEM-009",
        item_name: "Coffee",
        package_size: "500g",
        quantity: 3,
        unit_price: 800,
        original_price: 800,
        override_reason: null,
      },
    ],
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.get.mockImplementation((url: string) => {
      if (url.includes("/api/orders/ORD-009")) {
        return Promise.resolve({ success: true, data: BACKORDER_ORDER });
      }
      return Promise.resolve({
        success: true,
        data: [BACKORDER_ORDER],
        meta: { pages: 1, total: 1, page: 1, limit: 2000 },
      });
    });
  });

  it("renders the shortfall instead of white-screening the drawer", async () => {
    renderOrderTracking("admin");
    await waitFor(() => expect(screen.getByText("Shortfall", { selector: "strong" })).toBeInTheDocument());
    fireEvent.click(screen.getByText("Shortfall", { selector: "strong" }));

    await waitFor(() =>
      expect(screen.getByText(/Backorder - waiting for stock/i)).toBeInTheDocument()
    );
    expect(screen.getByText(/Coffee \(500g\): needed 3, available 0/)).toBeInTheDocument();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// The price box in the item editor — admin types the price beside the quantity
// ─────────────────────────────────────────────────────────────────────────────

describe("OrderTracking — price box in the item editor", () => {
  const RETAIL = {
    id: "ORD-001",
    customer_name: "Abebe G",
    phone: "+251911",
    city: "Addis",
    source: "website",
    order_type: "Online",
    status: "Pending",
    payment_status: "unpaid",
    total: 950,
    notes: "ordinary retail order",
    created_at: new Date().toISOString(),
    items: [
      {
        id: "11111111-1111-4111-8111-111111111111",
        item_name: "Chia Seed",
        package_size: "250g",
        quantity: 1,
        unit_price: 950,
        original_price: 950,
        override_reason: null,
      },
    ],
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.get.mockImplementation((url: string) => {
      if (url.includes("/api/orders/ORD-001")) {
        return Promise.resolve({ success: true, data: RETAIL });
      }
      if (url.includes("/api/products")) {
        return Promise.resolve({
          success: true,
          data: [{ id: "p-chia", name: "Chia Seed", package_size: "250g", price: 950 }],
        });
      }
      return Promise.resolve({
        success: true,
        data: MOCK_ORDERS,
        meta: { pages: 1, total: MOCK_ORDERS.length, page: 1, limit: 2000 },
      });
    });
    mockApi.patch.mockResolvedValue({ success: true, data: { id: "ORD-001", total: 700 } });
  });

  async function openItemEditor(role: string) {
    renderOrderTracking(role);
    await waitFor(() => expect(screen.getByText("Abebe G")).toBeInTheDocument());
    fireEvent.click(screen.getByText("Abebe G"));
    await waitFor(() => expect(screen.getByText(/modify order items/i, { selector: "button" })).toBeInTheDocument());
    fireEvent.click(screen.getByText(/modify order items/i, { selector: "button" }));
    await waitFor(() => expect(screen.getByLabelText("Price for Chia Seed")).toBeInTheDocument());
  }

  it("shows a price box beside the quantity for an administrator", async () => {
    await openItemEditor("admin");
    const price = screen.getByLabelText("Price for Chia Seed") as HTMLInputElement;
    expect(price.value).toBe("950");
  });

  it("sends the typed price with the item save", async () => {
    await openItemEditor("admin");
    fireEvent.change(screen.getByLabelText("Price for Chia Seed"), { target: { value: "700" } });
    fireEvent.click(screen.getByRole("button", { name: /save item changes/i }));

    await waitFor(() => {
      const call = mockApi.patch.mock.calls.find((c: unknown[]) => c[0] === "/api/orders/ORD-001/items");
      expect(call).toBeDefined();
      expect(call?.[1]).toEqual({
        items: [
          expect.objectContaining({
            id: "11111111-1111-4111-8111-111111111111",
            name: "Chia Seed",
            quantity: 1,
            price: 700,
          }),
        ],
      });
    });
  });

  it("does not send a price when the line stays at the catalogue price", async () => {
    await openItemEditor("admin");
    fireEvent.click(screen.getByRole("button", { name: /save item changes/i }));

    await waitFor(() => {
      const call = mockApi.patch.mock.calls.find((c: unknown[]) => c[0] === "/api/orders/ORD-001/items");
      expect(call).toBeDefined();
      expect((call?.[1] as any).items[0]).not.toHaveProperty("price");
    });
  });

  it("refuses a zero price before it reaches the server", async () => {
    const alertSpy = vi.spyOn(window, "alert").mockImplementation(() => {});
    await openItemEditor("admin");
    fireEvent.change(screen.getByLabelText("Price for Chia Seed"), { target: { value: "0" } });
    fireEvent.click(screen.getByRole("button", { name: /save item changes/i }));

    expect(alertSpy).toHaveBeenCalledWith(expect.stringMatching(/greater than 0/i));
    expect(
      mockApi.patch.mock.calls.some((c: unknown[]) => c[0] === "/api/orders/ORD-001/items")
    ).toBe(false);
    alertSpy.mockRestore();
  });

  it("gives a manager no price box at all", async () => {
    renderOrderTracking("manager");
    await waitFor(() => expect(screen.getByText("Abebe G")).toBeInTheDocument());
    fireEvent.click(screen.getByText("Abebe G"));
    await waitFor(() => expect(screen.getByText(/modify order items/i, { selector: "button" })).toBeInTheDocument());
    fireEvent.click(screen.getByText(/modify order items/i, { selector: "button" }));

    await waitFor(() => expect(screen.getByRole("button", { name: /save item changes/i })).toBeInTheDocument());
    expect(screen.queryByLabelText("Price for Chia Seed")).not.toBeInTheDocument();
  });
});
