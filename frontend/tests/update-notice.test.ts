import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  POLL_INTERVAL_MS,
  RELEASE_URL,
  fetchRelease,
  hardReload,
  isProductionHost,
  stripVersionParam,
} from "../src/lib/update-notice.ts";

  const fakeLocation = (href: string, extra: Record<string, unknown> = {}) => ({
    href,
    hostname: new URL(href).hostname,
    protocol: "https:",
    ...extra,
  } as unknown as Location)

const RELEASE = { id: "v-abc123-def456", released_at: "2026-12-07T11:05:00Z", notes: ["Price editing"] };

function mockFetch(impl: (url: string, init?: RequestInit) => Promise<Response>) {
  const spy = vi.fn(impl);
  vi.stubGlobal("fetch", spy);
  return spy;
}

describe("update-notice", () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("asks for release.json without letting any cache answer for it", async () => {
    const spy = mockFetch(async () => new Response(JSON.stringify(RELEASE), { status: 200 }));

    await expect(fetchRelease()).resolves.toEqual(RELEASE);
    expect(spy).toHaveBeenCalledWith(RELEASE_URL, { cache: "no-store" });
    expect(RELEASE_URL).toBe("/release.json");
  });

  it("returns null instead of throwing when the file is not there yet", async () => {
    mockFetch(async () => new Response("not found", { status: 404 }));
    await expect(fetchRelease()).resolves.toBeNull();
  });

  it("returns null when the page is offline", async () => {
    mockFetch(async () => { throw new TypeError("Failed to fetch"); });
    await expect(fetchRelease()).resolves.toBeNull();
  });

  it("returns null for a file with no id, so a broken manifest cannot blank the banner", async () => {
    mockFetch(async () => new Response(JSON.stringify({ notes: ["half written"] }), { status: 200 }));
    await expect(fetchRelease()).resolves.toBeNull();
  });

  it("polls every five minutes", () => {
    expect(POLL_INTERVAL_MS).toBe(300_000);
  });

  it("only speaks up on the production host", () => {
    const spy = vi.spyOn(window, "location", "get").mockReturnValue(fakeLocation("http://localhost:5173/"));
    expect(isProductionHost()).toBe(false);
    spy.mockReturnValue(fakeLocation("https://www.asellaorganic.com/"));
    expect(isProductionHost()).toBe(true);
  });
});

describe("hardReload", () => {
  it("unregisters the worker, empties its caches and navigates to a fresh url", async () => {
    const unregister = vi.fn(async () => true);
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: { getRegistrations: vi.fn(async () => [{ unregister }]) },
    });
    const deleteSpy = vi.fn(async () => true);
    vi.stubGlobal("caches", { keys: vi.fn(async () => ["asella-shell-v1", "asella-api", "unrelated"]), delete: deleteSpy });
    const replace = vi.fn();
    vi.spyOn(window, "location", "get").mockReturnValue(fakeLocation("https://asellaorganic.com/dashboard/tracking", { replace }));

    await hardReload(RELEASE);

    expect(unregister).toHaveBeenCalled();
    expect(deleteSpy).toHaveBeenCalledWith("asella-shell-v1");
    expect(deleteSpy).toHaveBeenCalledWith("asella-api");
    expect(deleteSpy).not.toHaveBeenCalledWith("unrelated");
    const navigated = new URL(replace.mock.calls[0][0] as string);
    expect(navigated.searchParams.get("v")).toBe("v-abc123-def");
    expect(navigated.pathname).toBe("/dashboard/tracking");
  });

  it("still reloads when the worker refuses to unregister", async () => {
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: { getRegistrations: vi.fn(async () => [{ unregister: async () => { throw new Error("nope"); } }]) },
    });
    const replace = vi.fn();
    vi.spyOn(window, "location", "get").mockReturnValue(fakeLocation("https://asellaorganic.com/", { replace }));

    await hardReload();
    expect(replace).toHaveBeenCalledTimes(1);
  });
});

describe("stripVersionParam", () => {
  it("removes the handshake parameter but keeps the rest of the url", () => {
    const replaceState = vi.fn();
    vi.spyOn(window, "history", "get").mockReturnValue({ ...window.history, state: null, replaceState } as unknown as History);
    vi.spyOn(window, "location", "get").mockReturnValue(fakeLocation("https://asellaorganic.com/dashboard/tracking?v=abc123&tab=open"));

    stripVersionParam();

    expect(replaceState).toHaveBeenCalledWith(null, "", "https://asellaorganic.com/dashboard/tracking?tab=open");
  });

  it("does nothing to a url that never had the parameter", () => {
    const replaceState = vi.fn();
    vi.spyOn(window, "history", "get").mockReturnValue({ ...window.history, replaceState } as unknown as History);
    vi.spyOn(window, "location", "get").mockReturnValue(fakeLocation("https://asellaorganic.com/"));

    stripVersionParam();
    expect(replaceState).not.toHaveBeenCalled();
  });
});
