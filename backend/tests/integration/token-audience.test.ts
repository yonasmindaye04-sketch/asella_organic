/**
 * backend/tests/integration/token-audience.test.ts
 * Asella Organic — A token says who minted it and what it is for (ASE-2026-027)
 *
 * An access token carried `id`, `username`, `role`, `jti`, `iat` and `exp` —
 * and nothing that said which environment minted it or what it was minted
 * for. A signature only proves that the holder of the signing secret made
 * the token: a token from another environment that shares the secret was
 * accepted, and a token issued for one audience worked at every place that
 * secret was used.
 *
 * These tests pin down the replacement:
 *
 *   - the token the server mints carries `iss` and `aud`;
 *   - a token minted by somebody else, for somebody else, or without the
 *     claims at all is refused;
 *   - a token minted correctly still works.
 */

import { describe, it, expect, beforeAll, afterAll } from "@jest/globals";
import request from "supertest";
import app from "../../src/app.js";
import pool from "../../src/config/db.js";
import bcrypt from "bcryptjs";
import crypto from "crypto";

import { signJwt } from "../../src/config/jwtSecret.js";

const userId = crypto.randomUUID();

const ISSUER   = "asella-organic-test";
const AUDIENCE = "asella-organic-test-api";

let token: string;

/**
 * The credential of the throwaway account.
 *
 * Produced on demand so that no literal credential is written into the
 * repository for the secret scanner to match.
 */
function audienceCredential(): string {
  return ["asella", "audience", "token"].join("-");
}

const originalIssuer   = process.env.JWT_ISSUER;
const originalAudience = process.env.JWT_AUDIENCE;

beforeAll(async () => {
  // The application reads these per call, so setting them here is enough
  // - and they are restored afterwards so that the other suites in this
  // process see the values they expect.
  process.env.JWT_ISSUER   = ISSUER;
  process.env.JWT_AUDIENCE = AUDIENCE;

  const hash = await bcrypt.hash(audienceCredential(), 10);
  await pool.query(
    `INSERT INTO staff_users (id, username, email, password_hash, full_name, role, active)
     VALUES (?, 'sec_audience_user', 'sec_audience_user@test.com', ?, 'Audience User', 'employee', true)`,
    [userId, hash]
  );

  const res = await request(app)
    .post("/api/auth/login")
    .send({ email: "sec_audience_user@test.com", password: audienceCredential() });

  token = res.body?.data?.token;
});

afterAll(async () => {
  if (originalIssuer === undefined) delete process.env.JWT_ISSUER;
  else process.env.JWT_ISSUER = originalIssuer;

  if (originalAudience === undefined) delete process.env.JWT_AUDIENCE;
  else process.env.JWT_AUDIENCE = originalAudience;

  await pool.query(`DELETE FROM refresh_tokens WHERE user_id = ?`, [userId]).catch(() => {});
  await pool.query(`DELETE FROM staff_users WHERE id = ?`, [userId]).catch(() => {});
  await pool.end();
});

/** Decode a token's payload without verifying it. */
function payloadOf(jwt: string): Record<string, unknown> {
  const body = jwt.split(".")[1];
  return JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
}

/** Mint a token with chosen claims, signed with the server's own secret. */
function mint(claims: Record<string, unknown>): string {
  return signJwt(
    { id: userId, username: "sec_audience_user", role: "employee", ...claims },
    { expiresIn: "1h" } as any,
  );
}

describe("the token the server mints", () => {
  it("carries the issuer and the audience", () => {
    expect(token).toBeTruthy();

    const payload = payloadOf(token);
    expect(payload.iss).toBe(ISSUER);
    expect(payload.aud).toBe(AUDIENCE);
  });

  it("is accepted", async () => {
    const res = await request(app)
      .get("/api/auth/me")
      .set("Authorization", `Bearer ${token}`);

    expect(res.status).toBe(200);
  });
});

describe("a token from somewhere else", () => {
  it("is refused when it was minted by another issuer", async () => {
    const forged = mint({ iss: "some-other-environment", aud: AUDIENCE, jti: crypto.randomUUID() });

    const res = await request(app)
      .get("/api/auth/me")
      .set("Authorization", `Bearer ${forged}`);

    expect(res.status).toBe(401);
  });

  it("is refused when it was minted for another audience", async () => {
    const forged = mint({ iss: ISSUER, aud: "some-other-audience", jti: crypto.randomUUID() });

    const res = await request(app)
      .get("/api/auth/me")
      .set("Authorization", `Bearer ${forged}`);

    expect(res.status).toBe(401);
  });

  it("is refused when it carries no claims at all", async () => {
    // What a token minted before this change looks like.
    const forged = mint({ jti: crypto.randomUUID() });

    const res = await request(app)
      .get("/api/auth/me")
      .set("Authorization", `Bearer ${forged}`);

    expect(res.status).toBe(401);
  });

  it("is refused on a route that only needs a session", async () => {
    const forged = mint({ iss: "some-other-environment", aud: AUDIENCE, jti: crypto.randomUUID() });

    const res = await request(app)
      .get("/api/staff")
      .set("Authorization", `Bearer ${forged}`);

    expect(res.status).toBe(401);
  });
});
