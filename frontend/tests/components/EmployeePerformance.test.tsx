/**
 * frontend/tests/components/EmployeePerformance.test.tsx
 * Asella Organic — Staff Sales Performance leaderboard
 *
 * The card used to rank the delivery team alongside the sales team, because
 * every staff member carries revenue on the same list. Drivers never sell an
 * order, so their initials appeared in a sales ranking with someone else's
 * money next to them. They are now left out, and the split between delivered
 * orders and orders still open is shown instead of an ambiguous total.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import { renderWithProviders } from "../utils/renderWithProviders";
import EmployeePerformance from "../../src/components/dashboard/EmployeePerformance";

vi.mock("../../src/services/api", () => ({
  api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}));

// The drill-down modal fetches its own data; it is not what this test covers.
vi.mock("../../src/components/dashboard/EmployeeDetailModal", () => ({
  default: () => null,
}));

const { api } = await import("../../src/services/api");
const mockApi = api as any;

const STAFF = [
  {
    id: "s1", full_name: "Sales One", role: "employee",
    orders_placed_count: 10, orders_delivered_count: 7, orders_open_count: 3,
    revenue_generated: 5000,
  },
  {
    id: "d1", full_name: "Driver Dan", role: "delivery",
    orders_placed_count: 0, orders_delivered_count: 40, orders_open_count: 0,
    revenue_generated: 90000,
  },
  {
    id: "s2", full_name: "Sales Two", role: "call_center",
    orders_placed_count: 6, orders_delivered_count: 6, orders_open_count: 0,
    revenue_generated: 2000,
  },
  {
    id: "s3", full_name: "Idle Staff", role: "employee",
    orders_placed_count: 0, orders_delivered_count: 0, orders_open_count: 0,
    revenue_generated: 0,
  },
];

beforeEach(() => {
  mockApi.get.mockReset();
  mockApi.get.mockResolvedValue({ data: { data: STAFF } });
});

describe("EmployeePerformance", () => {
  it("ranks sales people only — the delivery team is not a salesperson", async () => {
    renderWithProviders(<EmployeePerformance />);

    await waitFor(() => expect(screen.getByText("Sales One")).toBeTruthy());

    expect(screen.getByText("Sales Two")).toBeTruthy();
    expect(screen.queryByText("Driver Dan")).toBeNull();
    // Someone who sold nothing is not a performer either.
    expect(screen.queryByText("Idle Staff")).toBeNull();
  });

  it("splits the order count into delivered and open", async () => {
    renderWithProviders(<EmployeePerformance />);

    await waitFor(() => expect(screen.getByText("Sales One")).toBeTruthy());

    // 10 orders = 7 delivered + 3 still open.
    expect(screen.getByText("10 orders")).toBeTruthy();
    expect(screen.getByText("· 7 delivered")).toBeTruthy();
    expect(screen.getByText("· 3 open")).toBeTruthy();

    // Nothing open: the label would only be noise.
    const two = screen.getByText("Sales Two").closest("div[class*=group]") as HTMLElement;
    expect(two.textContent).toContain("· 6 delivered");
    expect(two.textContent).not.toContain("open");
  });
});
