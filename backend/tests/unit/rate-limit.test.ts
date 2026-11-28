/**
 * backend/tests/unit/rate-limit.test.ts
 * Asella Organic — Rate Limit Middleware Tests
 *
 * Tests src/middleware/rateLimit.ts:
 *   - generalRateLimit: returns 429 when exceeded (closes coverage gap)
 *
 * We use the /api/notifications/summary endpoint which requires auth —
 * this exercises the auth + rate-limit + 500-error paths together. To
 * reliably exceed the 600/min limit we send 605 requests with the
 * auth header.
 *
 * Run with:
 *   npx jest tests/unit/rate-limit.test.ts
 */

import request from "supertest";
import bcrypt  from "bcryptjs";
import { jest } from "@jest/globals";
import type { Request, Response } from "express";
import app from "../../src/app.js";
import pool from "../../src/config/db.js";
import { signJwt } from "../../src/config/jwtSecret.js";
import {
  generalRateLimit,
  orderRateLimit,
  loginRateLimit,
} from "../../src/middleware/rateLimit.js";

/* eslint-disable @typescript-eslint/no-explicit-any */

const TS = Date.now();
let adminToken: string;

beforeAll(async () => {
  const hash = await bcrypt.hash("TestPass123!", 10);
  await pool.query(
    `INSERT INTO staff_users (id, username, email, password_hash, full_name, role, active)
     VALUES (UUID(), ?, ?, ?, 'RL Tester', 'admin', true)
     ON DUPLICATE KEY UPDATE password_hash = VALUES(password_hash)`,
    [`rl_test_${TS}`, `rl_${TS}@asella.test`, hash]
  );
  const res = await request(app)
    .post("/api/auth/login")
    .send({ email: `rl_${TS}@asella.test`, password: "TestPass123!" });
  adminToken = res.body.data.token;
});

afterAll(async () => {
  await pool.query(`DELETE FROM staff_users WHERE username = ?`, [`rl_test_${TS}`]);
  await pool.end();
});

// ── Express-mock helpers for direct middleware calls ─────────────────────────
function makeReq(): Request {
  return {
    headers: {},
    socket: { remoteAddress: "127.0.0.1" },
  } as any;
}
function makeRes(): Response {
  const res: any = {
    status: jest.fn().mockReturnThis(),
    json:   jest.fn().mockReturnThis(),
  };
  return res as Response;
}

describe("generalRateLimit", () => {
  it("returns 429 once the per-minute request count is exceeded", async () => {
    // Limit is 600/minute. Make 605 sequential requests; expect at
    // least one 429 by the time the 601st request fires.
    const LIMIT = 605;
    let count429 = 0;
    for (let i = 0; i < LIMIT; i++) {
      const res = await request(app)
        .get("/api/auth/me")
        .set("Authorization", `Bearer ${adminToken}`);
      if (res.status === 429) {
        count429++;
        if (count429 >= 1) break;
      }
    }
    expect(count429).toBeGreaterThan(0);
  }, 120_000);
});

describe("loginRateLimit (direct)", () => {
  // Awaited: all three limiters are async, because check() consults Redis
  // when REDIS_URL is set. Calling them without awaiting asserted on a promise
  // that had not settled, so res.status had not been called and next() had
  // not run yet.
  it("returns 429 after the login attempt cap is exceeded", async () => {
    // Direct middleware call — avoids the 5-minute wait of an integration
    // burst test. The rate limit uses an LRU cache keyed by IP; rapid
    // calls from 127.0.0.1 will hit the cap.
    let saw429 = false;
    for (let i = 0; i < 15; i++) {
      const req  = makeReq();
      const res  = makeRes();
      const n    = jest.fn();
      await loginRateLimit(req, res, n);
      const status = (res as any).status.mock.calls[0]?.[0];
      if (status === 429) { saw429 = true; break; }
    }
    expect(saw429).toBe(true);
  });
});

describe("orderRateLimit (direct)", () => {
  it("returns 429 after the order cap is exceeded", async () => {
    let saw429 = false;
    for (let i = 0; i < 15; i++) {
      const req = makeReq();
      const res = makeRes();
      const n   = jest.fn();
      await orderRateLimit(req, res, n);
      const status = (res as any).status.mock.calls[0]?.[0];
      if (status === 429) { saw429 = true; break; }
    }
    expect(saw429).toBe(true);
  });
});

describe("generalRateLimit (direct)", () => {
  it("calls next() on first call (under limit)", async () => {
    const req = makeReq();
    const res = makeRes();
    const n   = jest.fn() as any;
    await generalRateLimit(req, res, n);
    expect(n).toHaveBeenCalledTimes(1);
  });
});

describe("generalRateLimit — per-user keying", () => {
  /**
   * `generalRateLimit` is mounted before the routers in app.ts, so it runs
   * before `authenticate` and cannot read `req.user`. It therefore verifies
   * the access token itself and counts the budget per signed-in staff
   * member, so one person's activity on a shared office connection no
   * longer spends everybody else's budget.
   */
  function makeAuthedReq(token: string, ip = "203.0.113.7"): Request {
    return {
      headers: { authorization: `Bearer ${token}` },
      cookies: {},
      socket: { remoteAddress: ip },
    } as any;
  }

  function userToken(id: string): string {
    return signJwt({
      id,
      username: "rl_keying",
      role: "admin",
      jti: `rl-keying-${id}-${Date.now()}`,
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
  }

  it("counts two different users from the same IP separately", async () => {
    // Two staff members behind one shared office connection. Each gets
    // their own bucket, so neither exhausts the other's.
    const tokenA = userToken("11111111-1111-4111-8111-111111111111");
    const tokenB = userToken("22222222-2222-4222-8222-222222222222");

    // Hammer user A's bucket on its own IP until it is exhausted.
    let aBlocked = false;
    for (let i = 0; i < 620; i++) {
      const req = makeAuthedReq(tokenA, "198.51.100.10");
      const res = makeRes();
      const n = jest.fn() as any;
      await generalRateLimit(req, res, n);
      if ((res as any).status.mock.calls[0]?.[0] === 429) { aBlocked = true; break; }
    }
    expect(aBlocked).toBe(true);

    // User B shares the same IP but has their own budget, so they are
    // still served.
    const reqB = makeAuthedReq(tokenB, "198.51.100.10");
    const resB = makeRes();
    const nB = jest.fn() as any;
    await generalRateLimit(reqB, resB, nB);
    expect((resB as any).status.mock.calls[0]?.[0]).not.toBe(429);
    expect(nB).toHaveBeenCalledTimes(1);
  }, 120_000);

  it("still counts unauthenticated requests on the IP", async () => {
    // No token: the request falls back to the IP key, so a shared address
    // is still capped for anonymous traffic.
    let saw429 = false;
    for (let i = 0; i < 620; i++) {
      const req = makeReq();
      const res = makeRes();
      const n = jest.fn() as any;
      await generalRateLimit(req, res, n);
      if ((res as any).status.mock.calls[0]?.[0] === 429) { saw429 = true; break; }
    }
    expect(saw429).toBe(true);
  }, 120_000);
});
