/**
 * backend/tests/unit/spa-routes.test.ts
 * Asella Organic — The shell is served for the app's own routes (ASE-2026-028)
 *
 * Every unmatched GET used to be answered with the application shell and
 * a 200, so a scanner could not tell a missing route from a page and a
 * crawler indexed the fallback.
 *
 * The list of the application's routes lives in `src/lib/spaRoutes.ts`, and
 * it has to stay in step with `frontend/src/App.tsx`. The last test in this
 * file reads that file and fails when the two drift apart.
 */

import { describe, it, expect } from "@jest/globals";
import { readFileSync } from "fs";
import path from "path";

import {
  isApplicationRoute,
  SPA_EXACT_ROUTES,
  SPA_PREFIX_ROUTES,
} from "../../src/lib/spaRoutes.js";

describe("the application's own routes", () => {
  it("are served the shell", () => {
    const pages = [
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
    ];

    for (const page of pages) {
      expect(isApplicationRoute(page)).toBe(true);
    }
  });

  it("include everything below the dashboard and the tracking path", () => {
    expect(isApplicationRoute("/dashboard")).toBe(true);
    expect(isApplicationRoute("/dashboard/orders")).toBe(true);
    expect(isApplicationRoute("/dashboard/change-password")).toBe(true);
    expect(isApplicationRoute("/track/ORD-2026-01-01-ABCDEF12")).toBe(true);
  });

  it("do not include a path that is not a route", () => {
    const strangers = [
      "/admin",
      "/panel",
      "/wp-admin",
      "/.env",
      "/package.json",
      "/robots.txt",
      "/dashboardx",
      "/some/random/path",
      "/login-as",
    ];

    for (const stranger of strangers) {
      expect(isApplicationRoute(stranger)).toBe(false);
    }
  });

  it("do not include the API or the image pipeline", () => {
    expect(isApplicationRoute("/api")).toBe(false);
    expect(isApplicationRoute("/api/products")).toBe(false);
    expect(isApplicationRoute("/api/v1/orders")).toBe(false);
    expect(isApplicationRoute("/image/logo.png")).toBe(false);
  });

  it("treat a trailing slash as the same page", () => {
    expect(isApplicationRoute("/checkout/")).toBe(true);
    expect(isApplicationRoute("/dashboard/orders/")).toBe(true);
  });
});

describe("the route list and the frontend", () => {
  it("cover every route the frontend declares", () => {
    const frontend = readFileSync(
      path.join(process.cwd(), "..", "frontend", "src", "App.tsx"),
      "utf8",
    );

    const declared = [...frontend.matchAll(/<Route\s+path="([^"]+)"/g)]
      .map((match) => match[1])
      .filter((route) => !route.includes(":"));

    // The exact routes are exact: "/brandnew" is not below "/" just
    // because everything is. Only the prefixes stand for what is below
    // them.
    const exact = new Set(SPA_EXACT_ROUTES);

    const uncovered = declared.filter((route) => {
      if (exact.has(route)) return false;
      return !SPA_PREFIX_ROUTES.some((prefix) => route.startsWith(prefix));
    });

    expect(uncovered).toEqual([]);
  });
});
