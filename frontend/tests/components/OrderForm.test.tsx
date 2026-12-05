/**
 * frontend/tests/components/OrderForm.test.tsx
 * The storefront order form must carry the bulk/franchise identity on the
 * order itself, not only in the free-text notes (migration 073).
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { screen, fireEvent, waitFor } from "@testing-library/react";
import { renderWithProviders } from "../utils/renderWithProviders";
import OrderForm from "../../src/components/storefront/OrderForm";

// The hook must return the same array on every render. A fresh array would
// change OrderForm's useEffect dependency, set state, re-render, and loop.
const { PRODUCTS } = vi.hoisted(() => ({
  PRODUCTS: [{
    id: "P1",
    name: "Moringa Powder",
    package_size: "500g",
    price: "800",
    description: "",
    image_url: "",
    featured: 0,
    tag: "",
    active: 1,
  }],
}));

vi.mock("../../src/hooks/useProducts", () => ({
  useProducts: () => ({
    products: PRODUCTS,
    loading: false,
    error: null,
    refreshProducts: vi.fn(),
  }),
}));

vi.mock("../../src/components/ui/ToastProvider", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));

vi.mock("../../src/LanguageContext", () => ({
  useLanguage: () => ({ t: (key: string) => key }),
}));

vi.mock("../../src/services/api", () => ({
  api: { post: vi.fn(), get: vi.fn(), patch: vi.fn() },
}));

const { api } = await import("../../src/services/api");
const mockApi = api as any;

beforeEach(() => {
  vi.clearAllMocks();
  mockApi.post.mockImplementation((url: string) => {
    if (url === "/api/orders") {
      return Promise.resolve({
        success: true,
        data: { id: "ORD-1", total: 700, tracking_token: "token" },
      });
    }
    return Promise.resolve({ success: true, data: null });
  });
  mockApi.get.mockResolvedValue({ success: false });
});

async function fillOrder(mode: "franchise" | "buy_now") {
  renderWithProviders(<OrderForm />, {
    preloadedState: {
      ui: { orderModalOpen: true, orderFormMode: mode },
    } as never,
  });

  fireEvent.change(screen.getByPlaceholderText("orderForm.customerNamePlaceholder"), {
    target: { value: "Cafe PLC" },
  });
  fireEvent.change(screen.getByPlaceholderText("911 234 567"), {
    target: { value: "911000111" },
  });
  fireEvent.change(screen.getByPlaceholderText("e.g. Bole, Lideta..."), {
    target: { value: "Bole" },
  });
  fireEvent.change(screen.getByLabelText("orderForm.itemLabel"), {
    target: { value: "Moringa Powder" },
  });
  fireEvent.change(screen.getByLabelText("orderForm.packageSize"), {
    target: { value: "500g" },
  });
}

async function submittedOrder() {
  fireEvent.click(screen.getByRole("button", { name: /common.submit/i }));
  await waitFor(() => {
    const call = mockApi.post.mock.calls.find((c: unknown[]) => c[0] === "/api/orders");
    expect(call).toBeDefined();
  });
  return mockApi.post.mock.calls.find((c: unknown[]) => c[0] === "/api/orders")?.[1];
}

describe("OrderForm — franchise identity", () => {
  it("sends the selected franchise type with a franchise order", async () => {
    await fillOrder("franchise");
    fireEvent.change(screen.getByLabelText("orderForm.franchiseType"), {
      target: { value: "Pharmacy" },
    });

    const payload = await submittedOrder();
    expect(payload.franchise_type).toBe("Pharmacy");
    // The notes line remains for readers that predate the column.
    expect(payload.notes).toContain("Franchise Type: Pharmacy");
  });

  it("does not send franchise_type with a retail order", async () => {
    await fillOrder("buy_now");

    const payload = await submittedOrder();
    expect(payload.franchise_type).toBeUndefined();
    expect(payload.notes ?? "").not.toContain("Franchise Type:");
  });
});
