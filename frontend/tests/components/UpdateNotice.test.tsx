import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, act } from "@testing-library/react";
import UpdateNotice from "../../src/components/ui/UpdateNotice.tsx";

const fakeLocation = (extra: Record<string, unknown> = {}) => ({
  href: "https://www.asellaorganic.com/",
  hostname: "www.asellaorganic.com",
  protocol: "https:",
  ...extra,
} as unknown as Location)
const V1 = { id: "v-one", released_at: "2026-12-07T11:00:00Z", notes: ["Old"] };
const V2 = { id: "v-two", released_at: "2026-12-07T11:05:00Z", notes: ["Price editing in the order drawer", "A shorter orders list"] };

/** Serve release.json from a value this test can change between polls. */
function serve(sequence: Array<typeof V1>) {
  let index = 0;
  const spy = vi.fn(async () => {
    const body = sequence[Math.min(index, sequence.length - 1)];
    index += 1;
    return new Response(JSON.stringify(body), { status: 200 });
  });
  vi.stubGlobal("fetch", spy);
  return spy;
}

beforeEach(() => {
  sessionStorage.clear();
  // The notice only runs on the production host; pretend to be there.
  vi.spyOn(window, "location", "get").mockReturnValue(fakeLocation());
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("UpdateNotice", () => {
  it("says nothing while the page is already the newest version", async () => {
    serve([V1]);
    render(<UpdateNotice />);
    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalled());
    expect(screen.queryByTestId("update-notice")).not.toBeInTheDocument();
  });

  it("appears with the details once a newer version is deployed", async () => {
    serve([V1, V2]);
    render(<UpdateNotice />);
    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalledTimes(1));

    // Coming back to the tab is when staleness matters most.
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });

    const notice = await screen.findByTestId("update-notice");
    expect(notice).toHaveTextContent("New version available");
    expect(notice).toHaveTextContent("Price editing in the order drawer");
    expect(notice).toHaveTextContent("A shorter orders list");
    expect(screen.getByRole("button", { name: "Reload" })).toBeInTheDocument();
  });

  it("drops the third detail, so the card stays a reminder and not a changelog", async () => {
    serve([V1, { ...V2, notes: ["one", "two", "three"] }]);
    render(<UpdateNotice />);
    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalledTimes(1));
    await act(async () => { window.dispatchEvent(new Event("focus")); });

    const notice = await screen.findByTestId("update-notice");
    expect(notice).toHaveTextContent("one");
    expect(notice).toHaveTextContent("two");
    expect(notice).not.toHaveTextContent("three");
  });

  it("stays hidden for the version a person dismissed", async () => {
    sessionStorage.setItem("asella_update_dismissed", V2.id);
    serve([V1, V2]);
    render(<UpdateNotice />);
    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalledTimes(1));
    await act(async () => { window.dispatchEvent(new Event("focus")); });

    expect(screen.queryByTestId("update-notice")).not.toBeInTheDocument();
  });

  it("remembers a dismissal and hides itself on Later", async () => {
    serve([V1, V2]);
    render(<UpdateNotice />);
    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalledTimes(1));
    await act(async () => { window.dispatchEvent(new Event("focus")); });

    expect(await screen.findByTestId("update-notice")).toBeInTheDocument();
    act(() => { screen.getByRole("button", { name: "Later" }).click(); });

    expect(screen.queryByTestId("update-notice")).not.toBeInTheDocument();
    expect(sessionStorage.getItem("asella_update_dismissed")).toBe(V2.id);
  });

  it("never reloads the page by itself", async () => {
    const replace = vi.fn();
    vi.spyOn(window, "location", "get").mockReturnValue(fakeLocation({ replace }));

    serve([V1, V2]);
    render(<UpdateNotice />);
    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalledTimes(1));
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    await screen.findByTestId("update-notice");

    expect(replace).not.toHaveBeenCalled();
  });
});
