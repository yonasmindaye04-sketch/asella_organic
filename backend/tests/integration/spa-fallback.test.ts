/**
 * backend/tests/integration/spa-fallback.test.ts
 * Asella Organic — A path that is not a route answers 404 (ASE-2026-028)
 *
 * Every unmatched GET used to be answered with the application shell and
 * a 200. To a scanner a path that did not exist and a page that did were
 * the same thing, and a crawler indexed the fallback.
 *
 * The shell is served for the routes the frontend has, and everything else
 * falls through to the 404 handler.
 */

import { describe, it, expect } from "@jest/globals";
import request from "supertest";
import app from "../../src/app.js";

describe("a path that is not one of the application's routes", () => {
  it("answers 404 instead of the app shell", async () => {
    const res = await request(app).get("/this-page-does-not-exist");

    expect(res.status).toBe(404);
    // Not the shell: the shell is HTML, the 404 handler answers JSON.
    expect(String(res.headers["content-type"] ?? "")).toMatch(/json/);
    expect(res.text ?? "").not.toMatch(/<div id="root"|<script/i);
  });

  it("answers 404 for the paths a scanner tries", async () => {
    const strangers = [
      "/wp-admin",
      "/.env",
      "/package.json",
      "/.git/config",
      "/api-docs",
      "/graphql",
    ];

    for (const stranger of strangers) {
      const res = await request(app).get(stranger);
      expect({ path: stranger, status: res.status }).toEqual({ path: stranger, status: 404 });
    }
  });

  it("still answers the API with its own 404", async () => {
    const res = await request(app).get("/api/no-such-route");

    expect(res.status).toBe(404);
    expect(res.body?.success).toBe(false);
  });

  it("leaves the application's own routes alone", async () => {
    // The shell is only served when the frontend build is present; where
    // it is not, the route falls through to the 404 as well. What must
    // not happen is that these paths are answered with something other
    // than the shell or the 404.
    for (const page of ["/checkout", "/login", "/track", "/dashboard"]) {
      const res = await request(app).get(page);

      expect([200, 404]).toContain(res.status);
      if (res.status === 200) {
        expect(String(res.headers["content-type"] ?? "")).toMatch(/html/);
      }
    }
  });
});
