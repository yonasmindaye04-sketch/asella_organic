/**
 * frontend/src/lib/update-notice.ts
 *
 * "New version available" — how a visitor learns that the site changed.
 *
 * The problem this solves is not the one the service worker solves. A
 * service worker swaps the app shell in the background, but the page a
 * customer already has open keeps running the old JavaScript until they
 * reload. After a deploy that changes behaviour, the oldest tab in the
 * shop is the one most likely to report a bug that was fixed an hour ago.
 *
 * /release.json is written by the deployment script. It is tiny, it is
 * fetched with cache: 'no-store', and every open tab polls it. When the id
 * changes, the tab shows a small banner and offers a Reload button:
 *
 *   - the banner only RELOADS; it does not try to update or unregister
 *     anything. This site's service worker does not replace the page it
 *     serves with a stale copy, so a plain reload is already correct. The
 *     clearing of the old worker's caches is a best-effort extra for the
 *     case where an old worker is still in control.
 *   - the page never reloads itself. A reload mid-form would throw away
 *     whatever the person was typing; only the button does it.
 */

/** Shape of /release.json, written by scripts/write-release.mjs. */
export interface ReleaseInfo {
  /** Per-deploy id. Any change invalidates every open tab. */
  id: string;
  /** ISO timestamp of the deploy. */
  released_at?: string;
  /** What changed, in the customer's words. */
  notes?: string[];
  /** A feature to mention by name, e.g. "Price editing". */
  title?: string;
}

/** How often an open tab asks whether it is current. */
export const POLL_INTERVAL_MS = 5 * 60 * 1000;

/** Where the deployment writes the description of the running version. */
export const RELEASE_URL = "/release.json";

/**
 * Is this fetch talking to the production shop?
 *
 * The banner is only useful to people using the deployed site. In a dev
 * server or an automated test there is no release.json to compare
 * against, and a reintroduced polling timer would make tests flaky.
 */
export function isProductionHost(): boolean {
  if (typeof window === "undefined") return false;
  // Optional-chained on purpose: a test harness may replace `location`
  // with a partial stub, and a missing hostname must read as "not us"
  // rather than throwing during render.
  const host = window.location?.hostname;
  return typeof host === "string" && host.includes("asellaorganic.com");
}

/**
 * Ask the server what is deployed right now.
 *
 * Returns null for every failure: no file yet, offline, a parse error.
 * This runs on every open tab every few minutes, and it has no business
 * throwing or logging into an operator's console from a customer's browser.
 */
export async function fetchRelease(): Promise<ReleaseInfo | null> {
  try {
    const res = await fetch(RELEASE_URL, { cache: "no-store" });
    if (!res.ok) return null;
    const json = (await res.json()) as ReleaseInfo;
    if (!json || typeof json.id !== "string" || json.id === "") return null;
    return json;
  } catch {
    return null;
  }
}

/**
 * Load a page again, past its caches.
 *
 * There is no header a page can set on its own navigation, so the
 * "hard" part is done from the inside:
 *
 *   1. ask the service worker's own caches to empty (best effort);
 *   2. unregister the worker so the next load cannot be answered with a
 *      cached shell;
 *   3. replace the history entry with a new URL that carries a
 *      one-off `?v=` parameter, so the request is a new cache key for
 *      the browser AND for Cloudflare, which otherwise replays
 *      index.html from the edge;
 *   4. the parameter is removed again on the way back in (see
 *      stripVersionParam), so a shared link never carries it.
 *
 * A failure at any of these steps must not leave the person stuck on the
 * old version, so the reload happens unconditionally at the end.
 */
export async function hardReload(target?: ReleaseInfo): Promise<void> {
  if (typeof window === "undefined") return;

  try {
    if ("serviceWorker" in navigator) {
      const registrations = await navigator.serviceWorker.getRegistrations();
      for (const registration of registrations) {
        try { await registration.unregister(); } catch { /* keep going */ }
      }
    }
  } catch {
    /* an unregisterable worker is not a reason to stay on the old build */
  }

  try {
    if (typeof caches !== "undefined") {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((key) => key.startsWith("asella-") || key.includes("__VERSION__"))
          .map(async (key) => { try { await caches.delete(key); } catch { /* ignore */ } }),
      );
    }
  } catch {
    /* ditto */
  }

  const url = new URL(window.location.href);
  url.searchParams.set("v", target?.id ? target.id.slice(0, 12) : Date.now().toString(36));
  window.location.replace(url.toString());
}

/**
 * Remove the `?v=` handshake parameter from the address bar.
 *
 * Called once on boot so the value stays in the history entry that made
 * the request and never in a link the person might copy. Called in a
 * try/catch because a browser with no History API is not worth a crash.
 */
export function stripVersionParam(): void {
  try {
    if (!window.location?.href) return;
    const url = new URL(window.location.href);
    if (!url.searchParams.has("v")) return;
    url.searchParams.delete("v");
    window.history.replaceState(window.history.state, "", url.toString());
  } catch {
    /* ignore */
  }
}
