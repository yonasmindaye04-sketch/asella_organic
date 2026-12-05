/**
 * frontend/tests/components/BulkOrdersPage.test.tsx
 * ASE-2026-029 — the negotiated price on a bulk order.
 *
 * The admin-only "Price (ETB)" field on the bulk order form used to be a
 * dead control: its value was never sent, so the order was priced from
 * the catalogue and the price the administrator typed vanished without a
 * word. It now carries a negotiated price, with a mandatory reason, and
 * only an administrator can send one.
 *
 * The page is tested with the layout stubbed out — DashboardLayout pulls
 * in the dashboard chrome, which polls the API on a timer and has
 * nothing to do with pricing.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { screen, waitFor, fireEvent } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { renderWithProviders } from "../utils/renderWithProviders";
import BulkOrdersPage from "../../src/pages/BulkOrdersPage";

vi.mock("../../src/layouts/DashboardLayout", () => ({
  default: ({ children }: any) => <div>{children}</div>,
}));

vi.mock("../../src/services/api", () => ({
  api: {
    get: vi.fn(),
    post: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
  },
}));

const { api } = await import("../../src/services/api");
const mockApi = api as any;

const MOCK_PRODUCTS = [
  {
    id: "11111111-1111-4111-8111-111111111111",
    name: "Moringa Powder",
    package_size: "500g",
    price: "800",
    description: "",
    image_url: "",
    featured: 0,
    tag: "",
    active: 1,
  },
];

function renderBulkOrders(role = "admin") {
  return renderWithProviders(
    <MemoryRouter>
      <BulkOrdersPage />
    </MemoryRouter>,
    { preloadedState: { auth: { user: { role }, isAuthenticated: true } } as never }
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mockApi.get.mockResolvedValue({ success: true, data: MOCK_PRODUCTS });
  mockApi.post.mockResolvedValue({
    success: true,
    data: { id: "ORD-2026-1204-abc12345", total: 700 },
  });
});

describe("BulkOrdersPage — negotiated prices", () => {
  async function fillLine(price?: string) {
    await waitFor(() => expect(screen.getByText("Item Details")).toBeInTheDocument());

    fireEvent.change(screen.getByLabelText("Item"), {
      target: { value: "Moringa Powder" },
    });
    fireEvent.change(screen.getByLabelText("Package Size"), {
      target: { value: "500g" },
    });

    if (price !== undefined) {
      fireEvent.change(screen.getByLabelText(/Negotiated Price \(ETB\)/i), {
        target: { value: price },
      });
    }
  }

  it("shows the negotiated price and reason fields to an admin", async () => {
    renderBulkOrders("admin");
    await fillLine();

    expect(screen.getByLabelText(/Negotiated Price \(ETB\)/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/Negotiated Price Reason/i)).toBeInTheDocument();
    // The catalogue price is shown as a hint, so the administrator can
    // see what the line would otherwise cost.
    expect(screen.getByText(/Catalogue:\s*800/)).toBeInTheDocument();
  });

  it("does not show the negotiated price fields to a manager", async () => {
    renderBulkOrders("manager");
    await waitFor(() => expect(screen.getByText("Item Details")).toBeInTheDocument());

    expect(screen.queryByLabelText(/Negotiated Price \(ETB\)/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/Negotiated Price Reason/i)).not.toBeInTheDocument();
  });

  it("sends the negotiated price and the reason with the order", async () => {
    renderBulkOrders("admin");
    await fillLine("700");
    fireEvent.change(screen.getByLabelText("Franchise Type"), {
      target: { value: "Pharmacy" },
    });
    fireEvent.change(screen.getByLabelText(/Negotiated Price Reason/i), {
      target: { value: "Annual partner agreement" },
    });

    fireEvent.change(screen.getByLabelText(/Company \/ Entity Name/i), {
      target: { value: "Cosmetics Store PLC" },
    });
    fireEvent.change(screen.getByLabelText(/Phone Number/i), {
      target: { value: "911000111" },
    });
    fireEvent.change(screen.getByLabelText(/Location/i), {
      target: { value: "Bole" },
    });

    fireEvent.click(screen.getByRole("button", { name: /submit bulk order/i }));

    await waitFor(() => {
      const call = mockApi.post.mock.calls.find(
        (c: unknown[]) => c[0] === "/api/orders"
      );
      expect(call).toBeDefined();
      // The durable marker travels with the order; the notes line is only
      // the compatibility copy.
      expect((call?.[1] as any).franchise_type).toBe("Pharmacy");
      expect((call?.[1] as any).notes).toContain("Franchise Type: Pharmacy");
      expect((call?.[1] as any).negotiated_prices).toEqual([
        {
          product_id: MOCK_PRODUCTS[0].id,
          name: "Moringa Powder",
          package_size: "500g",
          price: 700,
          reason: "Annual partner agreement",
        },
      ]);
    });
  });

  it("refuses to submit a negotiated price without a reason", async () => {
    renderBulkOrders("admin");
    await fillLine("700");

    fireEvent.change(screen.getByLabelText(/Company \/ Entity Name/i), {
      target: { value: "Cosmetics Store PLC" },
    });
    fireEvent.change(screen.getByLabelText(/Phone Number/i), {
      target: { value: "911000111" },
    });
    fireEvent.change(screen.getByLabelText(/Location/i), {
      target: { value: "Bole" },
    });

    fireEvent.click(screen.getByRole("button", { name: /submit bulk order/i }));

    await waitFor(() => {
      expect(screen.getByText(/reason is required/i)).toBeInTheDocument();
    });
    expect(
      mockApi.post.mock.calls.some((c: unknown[]) => c[0] === "/api/orders")
    ).toBe(false);
  });

  it("refuses to submit a negotiated price above the catalogue price", async () => {
    renderBulkOrders("admin");
    await fillLine("900");

    fireEvent.change(screen.getByLabelText(/Negotiated Price Reason/i), {
      target: { value: "Too high" },
    });
    fireEvent.change(screen.getByLabelText(/Company \/ Entity Name/i), {
      target: { value: "Cosmetics Store PLC" },
    });
    fireEvent.change(screen.getByLabelText(/Phone Number/i), {
      target: { value: "911000111" },
    });
    fireEvent.change(screen.getByLabelText(/Location/i), {
      target: { value: "Bole" },
    });

    fireEvent.click(screen.getByRole("button", { name: /submit bulk order/i }));

    await waitFor(() => {
      expect(screen.getByText(/cannot be priced above the catalogue price/i)).toBeInTheDocument();
    });
    expect(
      mockApi.post.mock.calls.some((c: unknown[]) => c[0] === "/api/orders")
    ).toBe(false);
  });

  it("does not send negotiated prices when the admin leaves the price empty", async () => {
    renderBulkOrders("admin");
    await fillLine();

    fireEvent.change(screen.getByLabelText(/Company \/ Entity Name/i), {
      target: { value: "Cosmetics Store PLC" },
    });
    fireEvent.change(screen.getByLabelText(/Phone Number/i), {
      target: { value: "911000111" },
    });
    fireEvent.change(screen.getByLabelText(/Location/i), {
      target: { value: "Bole" },
    });

    fireEvent.click(screen.getByRole("button", { name: /submit bulk order/i }));

    await waitFor(() => {
      const call = mockApi.post.mock.calls.find(
        (c: unknown[]) => c[0] === "/api/orders"
      );
      expect(call).toBeDefined();
      expect((call?.[1] as any).negotiated_prices).toBeUndefined();
    });
  });
});
