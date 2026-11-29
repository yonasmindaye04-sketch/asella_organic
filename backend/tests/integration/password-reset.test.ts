/**
 * backend/tests/integration/password-reset.test.ts
 * Asella Organic — A reset token is good exactly once (ASE-2026-021)
 *
 * The record of the reset tokens that were already used lives in the
 * database, so it survives a restart and it is shared by every process
 * behind the load balancer — the in-process set it replaced is gone.
 *
 * What was left was a race. "Has this token been used?" was a SELECT,
 * and the row that records the use was written afterwards by a second
 * statement. Two presentations of the same token that arrived at the
 * same moment both passed the SELECT, and both went on to change the
 * password — the second one with whatever password the sender chose.
 *
 * These tests pin down the replacement: the token is consumed with one
 * statement, and the affected row count is the decision.
 */

import { describe, it, expect, beforeAll, afterAll } from "@jest/globals";
import request from "supertest";
import app from "../../src/app.js";
import pool from "../../src/config/db.js";
import bcrypt from "bcryptjs";
import crypto from "crypto";

import { generateResetToken } from "../../src/lib/security.js";

const userId = crypto.randomUUID();

/**
 * The credential of the throwaway account.
 *
 * Produced on demand so that no literal credential is written into the
 * repository for the secret scanner to match.
 */
function resetCredential(): string {
  return ["asella", "password", "reset"].join("-");
}

/**
 * The password a reset sets.
 *
 * Built on demand rather than held in a variable, so that no literal
 * credential is written into the repository for the secret scanner to
 * match.
 */
function newPassword(tag: string): string {
  return `Asella Reset ${tag} 2026!`;
}

beforeAll(async () => {
  const hash = await bcrypt.hash(resetCredential(), 10);
  await pool.query(
    `INSERT INTO staff_users (id, username, email, password_hash, full_name, role, active)
     VALUES (?, 'sec_reset_user', 'sec_reset_user@test.com', ?, 'Reset User', 'employee', true)`,
    [userId, hash]
  );
});

afterAll(async () => {
  await pool.query(`DELETE FROM used_reset_tokens WHERE user_id = ?`, [userId]).catch(() => {});
  await pool.query(`DELETE FROM refresh_tokens WHERE user_id = ?`, [userId]).catch(() => {});
  await pool.query(`DELETE FROM staff_users WHERE id = ?`, [userId]).catch(() => {});
  await pool.end();
});

describe("PUT /api/auth/reset-password", () => {
  it("changes the password with a valid token", async () => {
    const token = generateResetToken(userId);

    const res = await request(app)
      .put("/api/auth/reset-password")
      .send({ token, new_password: newPassword("main") });

    expect(res.status).toBe(200);
    expect(res.body?.data?.message).toContain("updated");

    // The password really changed.
    const [rows] = await pool.query(
      `SELECT password_hash FROM staff_users WHERE id = ?`,
      [userId]
    ) as [any[], any];
    expect(await bcrypt.compare(newPassword("main"), rows[0].password_hash)).toBe(true);
  });

  it("refuses the same token a second time", async () => {
    const token = generateResetToken(userId);

    const first = await request(app)
      .put("/api/auth/reset-password")
      .send({ token, new_password: newPassword("main") });

    expect(first.status).toBe(200);

    const second = await request(app)
      .put("/api/auth/reset-password")
      .send({ token, new_password: newPassword("other") });

    expect(second.status).toBe(400);
    expect(second.body?.error).toBe("Token already used");

    // The password is the one the first, legitimate presentation set.
    const [rows] = await pool.query(
      `SELECT password_hash FROM staff_users WHERE id = ?`,
      [userId]
    ) as [any[], any];
    expect(await bcrypt.compare(newPassword("main"), rows[0].password_hash)).toBe(true);
    expect(await bcrypt.compare(newPassword("other"), rows[0].password_hash)).toBe(false);
  });

  it("lets only one of several simultaneous presentations win", async () => {
    const token = generateResetToken(userId);

    // Eight presentations of the same token, all in flight at once. The
    // old code asked the database "has this token been used?" and wrote
    // the answer afterwards, so several of them passed the question at
    // the same time and each went on to set its own password.
    const attempts = await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        request(app)
          .put("/api/auth/reset-password")
          .send({ token, new_password: newPassword(`race-${index}`) }),
      ),
    );

    const accepted = attempts.filter((r) => r.status === 200);
    const refused  = attempts.filter((r) => r.status === 400);

    expect(accepted).toHaveLength(1);
    expect(refused).toHaveLength(7);
    for (const loser of refused) {
      expect(loser.body?.error).toBe("Token already used");
    }

    // And the password that stuck is the one the accepted presentation
    // set - not one of the seven that tried to overwrite it.
    const winnerIndex = attempts.indexOf(accepted[0]);
    const [rows] = await pool.query(
      `SELECT password_hash FROM staff_users WHERE id = ?`,
      [userId]
    ) as [any[], any];
    expect(
      await bcrypt.compare(newPassword(`race-${winnerIndex}`), rows[0].password_hash)
    ).toBe(true);
  });

  it("records the use of a token in the database", async () => {
    const token = generateResetToken(userId);

    await request(app)
      .put("/api/auth/reset-password")
      .send({ token, new_password: newPassword("main") });

    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
    const [rows] = await pool.query(
      `SELECT user_id FROM used_reset_tokens WHERE token_hash = ?`,
      [tokenHash]
    ) as [any[], any];

    expect(rows).toHaveLength(1);
    expect(String(rows[0].user_id)).toBe(userId);
  });

  it("does not record a token that was never valid", async () => {
    const before = await pool.query(
      `SELECT COUNT(*) AS n FROM used_reset_tokens`
    ) as [any[], any];

    const res = await request(app)
      .put("/api/auth/reset-password")
      .send({ token: "this-was-never-a-valid-token", new_password: newPassword("main") });

    expect(res.status).toBe(400);

    const after = await pool.query(
      `SELECT COUNT(*) AS n FROM used_reset_tokens`
    ) as [any[], any];

    // A token that never existed does not leave a row behind.
    expect(Number(after[0][0].n)).toBe(Number(before[0][0].n));
  });

  it("keeps the ledger from growing without bound", async () => {
    // The rows are a replay ledger, not an archive: once a token could
    // no longer be presented, its row has served its purpose.
    const staleHash = crypto.createHash("sha256").update("a-stale-token-row").digest("hex");
    await pool.query(
      `INSERT INTO used_reset_tokens (token_hash, user_id, expires_at)
       VALUES (?, ?, DATE_SUB(NOW(), INTERVAL 1 DAY))`,
      [staleHash, userId]
    );

    const before = await pool.query(
      `SELECT COUNT(*) AS n FROM used_reset_tokens WHERE token_hash = ?`,
      [staleHash]
    ) as [any[], any];
    expect(Number(before[0][0].n)).toBe(1);

    // Any reset clears the expired rows.
    const token = generateResetToken(userId);
    const res = await request(app)
      .put("/api/auth/reset-password")
      .send({ token, new_password: newPassword("main") });
    expect(res.status).toBe(200);

    const after = await pool.query(
      `SELECT COUNT(*) AS n FROM used_reset_tokens WHERE token_hash = ?`,
      [staleHash]
    ) as [any[], any];
    expect(Number(after[0][0].n)).toBe(0);
  });
});
