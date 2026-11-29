/**
 * src/lib/spaRoutes.ts
 * Asella Organic — Which paths are application routes (ASE-2026-028)
 *
 * The SPA fallback used to answer every unmatched GET with the
 * application shell and a 200. A path that does not exist and a page that
 * does were the same thing to a scanner and to a crawler: the fallback
 * said "here is the app", so nothing below it could be told apart from a
 * missing route.
 *
 * The shell is served for the routes the frontend actually has, and
 * nothing else. Everything else falls through to the 404 handler.
 *
 * The list below mirrors the routes in `frontend/src/App.tsx`. A unit test
 * reads that file and fails when the two drift apart, so a new page in
 * the frontend cannot quietly become a 404 - or quietly become a page
 * that was never there.
 */

/** Paths that are a page of their own. */
export const SPA_EXACT_ROUTES: readonly string[] = [
  "/",
  "/checkout",
  "/telegram-store",
  "/tma",
  "/community-videos",
  "/login",
  "/affiliate",
  "/privacy",
  "/terms",
  "/track",
  "/dashboard",
];

/** Paths that stand for everything below them. */
export const SPA_PREFIX_ROUTES: readonly string[] = [
  "/track/",
  "/dashboard/",
];

/**
 * Whether a path is one of the application's own routes.
 *
 * `/api` and `/image` are not: they belong to the API and to the image
 * pipeline, and they are answered there.
 */
export function isApplicationRoute(pathname: string): boolean {
  // Normalise: a trailing slash is the same page, except for the root.
  const cleaned = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;

  if (cleaned.startsWith("/api") || cleaned.startsWith("/image")) return false;

  if (SPA_EXACT_ROUTES.includes(cleaned)) return true;

  return SPA_PREFIX_ROUTES.some((prefix) => cleaned.startsWith(prefix));
}
