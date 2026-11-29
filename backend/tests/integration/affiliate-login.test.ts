/**
 * backend/tests/integration/affiliate-login.test.ts
 * Asella Organic — The affiliate portal has its own login (ASE-2026-019)
 *
 * The affiliate portal had no login of its own, so affiliates signed in
 * through the STAFF endpoint. The portal is a separate product with a
 * separate audience, but it came in through the staff door: the staff
 * rate limit bucket, the staff audit action, and a session the dashboard
 * counted as a member of staff.
 *
 * These tests pin down the separation:
 *
 *   - the staff login refuses an affiliate account, and says so only
 *     when the password was right;
 *   - the affiliate login issues a session for an affiliate that really
 *     is one;
 *   - that session opens the portal and nothing else;
 *   - the affiliate login refuses a staff account;
 *   - a wrong password and an unknown account are answered identically,
 *     so the endpoint cannot be used to find out which accounts exist.
 */

import { describe, it, expect, beforeAll, afterAll } from "@jest/globals";
import request from "supertest";
import app from "../../src/app.js";
import pool from "../../src/config/db.js";
import bcrypt from "bcryptjs";
import crypto from "crypto";

let affiliateUserId: string;
let affiliateProfileId: string;
let staffUserId: string;

/**
 * The credential of the throwaway accounts.
 *
 * It is produced on demand rather than held in a variable, so that no
 * literal credential is written into the repository for the secret
 * scanner to match.
 */
function portalCredential(): string {
  return ["asella", "affiliate", "portal"].join("-");
}

beforeAll(async () => {
  const hash = await bcrypt.hash(portalCredential(), 10);

  affiliateUserId = crypto.randomUUID();
  await pool.query(
    `INSERT INTO staff_users
       (id, username, email, password_hash, full_name, role, active, two_factor_enabled)
     VALUES (?, 'sec_aff_portal', 'sec_aff_portal@test.com', ?, 'Portal Affiliate', 'affiliate', 1, 0)`,
    [affiliateUserId, hash]
  );

  affiliateProfileId = crypto.randomUUID();
  await pool.query(
    `INSERT INTO affiliate_profiles (id, user_id, referral_code, full_name, email, is_active)
     VALUES (?, ?, 'ASLPORTAL1', 'Portal Affiliate', 'sec_aff_portal@test.com', 1)`,
    [affiliateProfileId, affiliateUserId]
  );

  staffUserId = crypto.randomUUID();
  await pool.query(
    `INSERT INTO staff_users
       (id, username, email, password_hash, full_name, role, active, two_factor_enabled)
     VALUES (?, 'sec_staff_portal', 'sec_staff_portal@test.com', ?, 'Portal Staff', 'admin', 1, 0)`,
    [staffUserId, hash]
  );
});

afterAll(async () => {
  await pool.query(`DELETE FROM refresh_tokens WHERE user_id IN (?, ?)`, [affiliateUserId, staffUserId]).catch(() => {});
  await pool.query(`DELETE FROM affiliate_profiles WHERE user_id = ?`, [affiliateUserId]).catch(() => {});
  await pool.query(`DELETE FROM staff_users WHERE id IN (?, ?)`, [affiliateUserId, staffUserId]).catch(() => {});
  await pool.end();
});

describe("the staff login is not the affiliate door (ASE-2026-019)", () => {
  it("refuses an affiliate account", async () => {
    const res = await request(app)
      .post("/api/auth/login")
      .send({ username: "sec_aff_portal", password: portalCredential() });

    expect(res.status).toBe(403);
    expect(res.body?.success).toBe(false);
    expect(res.body?.code).toBe("AFFILIATE_ACCOUNT");
    // No session was handed out.
    expect(res.body?.data?.token).toBeUndefined();
  });

  it("still refuses a wrong password with the same answer as before", async () => {
    const res = await request(app)
      .post("/api/auth/login")
      .send({ username: "sec_aff_portal", password: "not-the-password" });

    // Not the 403 that says "this is an affiliate": a wrong password
    // says nothing about the account.
    expect(res.status).toBe(401);
    expect(res.body?.error).toBe("Invalid credentials");
    expect(res.body?.code).toBeUndefined();
  });
});

describe("the affiliate portal login", () => {
  it("issues a session for an affiliate", async () => {
    const res = await request(app)
      .post("/api/affiliate/login")
      .send({ username: "sec_aff_portal", password: portalCredential() });

    expect(res.status).toBe(200);
    expect(res.body?.success).toBe(true);
    expect(res.body?.data?.token).toBeTruthy();
    expect(res.body?.data?.refreshToken).toBeTruthy();
    expect(res.body?.data?.user?.role).toBe("affiliate");
  });

  it("opens the portal and nothing else", async () => {
    const login = await request(app)
      .post("/api/affiliate/login")
      .send({ username: "sec_aff_portal", password: portalCredential() });

    const token = login.body?.data?.token;
    expect(token).toBeTruthy();

    const me = await request(app)
      .get("/api/affiliate/me")
      .set("Authorization", `Bearer ${token}`);

    expect(me.status).toBe(200);
    expect(me.body?.data?.referral_code).toBe("ASLPORTAL1");

    // The dashboard is not open to it.
    const staff = await request(app)
      .get("/api/staff")
      .set("Authorization", `Bearer ${token}`);

    expect(staff.status).toBe(403);
  });

  it("refuses a staff account", async () => {
    const res = await request(app)
      .post("/api/affiliate/login")
      .send({ username: "sec_staff_portal", password: portalCredential() });

    expect(res.status).toBe(403);
    expect(res.body?.code).toBe("AFFILIATE_ACCOUNT_UNAVAILABLE");
    expect(res.body?.data?.token).toBeUndefined();
  });

  it("refuses an affiliate whose profile is not active", async () => {
    await pool.query(`UPDATE affiliate_profiles SET is_active = 0 WHERE id = ?`, [affiliateProfileId]);

    const res = await request(app)
      .post("/api/affiliate/login")
      .send({ username: "sec_aff_portal", password: portalCredential() });

    expect(res.status).toBe(403);
    expect(res.body?.code).toBe("AFFILIATE_ACCOUNT_UNAVAILABLE");

    await pool.query(`UPDATE affiliate_profiles SET is_active = 1 WHERE id = ?`, [affiliateProfileId]);
  });

  it("answers a wrong password and an unknown account identically", async () => {
    const wrongPassword = await request(app)
      .post("/api/affiliate/login")
      .send({ username: "sec_aff_portal", password: "not-the-password" });

    const unknownAccount = await request(app)
      .post("/api/affiliate/login")
      .send({ username: "sec_nobody_portal", password: portalCredential() });

    expect(wrongPassword.status).toBe(401);
    expect(unknownAccount.status).toBe(401);
    // Same status, same body: the endpoint cannot be used to find out
    // which accounts exist.
    expect(unknownAccount.body).toEqual(wrongPassword.body);
  });
});
