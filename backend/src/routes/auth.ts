/**
 * src/routes/auth.ts
 * Asella Organic — Authentication Routes (MySQL)
 *
 * Changes from v2:
 *   + Login now ALSO sets HttpOnly cookies (access_token + refresh_token)
 *     in addition to returning tokens in the response body.
 *     → Browser clients get cookie-based security automatically.
 *     → Existing API / mobile clients are unaffected (tokens still in body).
 *   + POST /auth/logout now also clears both cookies.
 *   + GET  /auth/me — returns current user profile from cookie or Bearer token.
 *   + All console.error replaced with structured logger.
 *   + Removed duplicate legacy /auth/staff routes (POST, GET, PATCH, DELETE)
 *     to enforce strict 2FA via /api/staff (Fixes F-05, F-06, F-07).
 */

import { Router, Request, Response, CookieOptions } from "express";
import bcrypt   from "bcryptjs";
import crypto   from "crypto";
import pool     from "../config/db.js";
import { authenticate, issueSessionTokens, issueTokens, invalidateUserStatusCache, revokeUserSessions } from "../middleware/auth.js";
import { loginRateLimit } from "../middleware/rateLimit.js";
import { validate }       from "../middleware/validate.js";
import {
  LoginSchema, ResetRequestSchema,
  ResetConfirmSchema,
} from "../schemas/index.js";
import { generateResetToken, verifyResetToken, sanitizeInput } from "../lib/security.js";
import { createLogger } from "../lib/logger.js";

const router = Router();

const DUMMY_HASH   = "$2b$12$invalidhashpadding00000000000000000000000000";

// ── Cookie config ─────────────────────────────────────────────────────────────
const IS_PROD = process.env.NODE_ENV === "production";

const ACCESS_COOKIE: CookieOptions = {
  httpOnly: true,
  secure:   IS_PROD,
  sameSite: "strict",
  maxAge:   1 * 60 * 60 * 1_000,  // 1 hour
  path:     "/",
};

const REFRESH_COOKIE: CookieOptions = {
  httpOnly: true,
  secure:   IS_PROD,
  sameSite: "strict",
  maxAge:   24 * 60 * 60 * 1_000,  // 24 hours
  path:     "/api/auth",          // Scope refresh cookie to auth routes only
};

const CLEAR_OPTS: CookieOptions = { httpOnly: true, secure: IS_PROD, sameSite: "strict", path: "/" };

/**
 * Mark a response that carries a session token as uncacheable.
 *
 * ASE-2026-024: /api/auth/login returned a live access token and refresh
 * token with no cache directives. Any shared cache between the client and
 * the API — a CDN, a corporate proxy, a browser's back/forward cache —
 * was free to keep the body and hand the same tokens to the next person
 * who asked for them. A response that carries a credential says so.
 */
function noStore(res: Response): void {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
}

// ── Refresh token helpers ────────────────────────────────────────────────────

/**
 * Refresh tokens are opaque: a random string the client keeps and the
 * server only ever sees the digest of. The digest is what the table
 * stores, so a dump of the database does not hand out live sessions.
 */
function hashRefreshToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

// ── Audit helper ──────────────────────────────────────────────────────────────
async function audit(
  actor:  string,
  action: "LOGIN" | "LOGOUT" | "RESET_REQUEST" | "RESET_CONFIRM" | "STAFF_CREATED" | "PASSWORD_CHANGED" | "REFRESH_REUSE" | "AFFILIATE_LOGIN" | "AFFILIATE_LOGIN_REDIRECT",
  note:   string
): Promise<void> {
  try {
    await pool.query(
      `INSERT INTO audit_log (table_name, record_id, actor, action, old_values, new_values)
       VALUES ('staff_users', NULL, ?, ?, NULL, ?)`,
      [actor, action, JSON.stringify({ note })]
    );
  } catch { /* never block request */ }
}

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/auth/login
// ─────────────────────────────────────────────────────────────────────────────
router.post("/login", loginRateLimit, validate(LoginSchema),
  async (req: Request, res: Response): Promise<void> => {
    const log = createLogger(req);
    const { username, password } = req.body as { username: string; password: string };

    const [rows] = await pool.query(
      `SELECT id, full_name, username, password_hash, role, location, session_epoch
       FROM staff_users WHERE (email = ? OR username = ?) AND active = true`,
      [username, username]
    ) as [any[], any];

    const user  = rows[0];
    const valid = user
      ? await bcrypt.compare(password, user.password_hash)
      : (await bcrypt.compare(password, DUMMY_HASH), false);

    await audit(username, "LOGIN", `success=${valid}`);

    if (!valid || !user) {
      log.warn("Failed login attempt", { username });
      res.status(401).json({ success: false, error: "Invalid credentials" });
      return;
    }

    // ── An affiliate is not a staff member (ASE-2026-019) ──────────────
    //
    // Affiliates have their own portal and their own login
    // (POST /api/affiliate/login). Until they had one, they came in
    // through this endpoint, which is the staff door: the same rate
    // limit bucket, the same audit action, and a session that the
    // dashboard sees as a member of staff.
    //
    // The answer is only given when the password was RIGHT. A wrong
    // password and an unknown account both get "Invalid credentials", so
    // this cannot be used to find out which accounts exist or what they
    // are - the caller already proved they know the password.
    if (user.role === "affiliate") {
      await audit(username, "AFFILIATE_LOGIN_REDIRECT", "affiliate account refused at the staff login");
      log.info("Affiliate account refused at the staff login", { userId: user.id });
      res.status(403).json({
        success: false,
        error: "This is an affiliate account. Sign in at the affiliate portal.",
        code: "AFFILIATE_ACCOUNT",
      });
      return;
    }

    // The token carries the account's session epoch (ASE-2026-018): a
    // password change moves the epoch on, and every token minted before
    // that is refused from then on.
    const { accessToken, refreshToken } = await issueSessionTokens({
      id: user.id, username: user.username, role: user.role as any,
      sessionEpoch: Number(user.session_epoch ?? 0),
    });

    // This body carries live session tokens — no cache may keep it.
    noStore(res);

    // ── Set HttpOnly cookies (browser clients) ────────────────────────────
    res.cookie("access_token",  accessToken,  ACCESS_COOKIE);
    res.cookie("refresh_token", refreshToken, REFRESH_COOKIE);

    log.info("Login", { userId: user.id, role: user.role });

    // Tokens also in body — existing API/mobile clients unchanged
    res.json({
      success: true,
      data: {
        token:        accessToken,
        refreshToken,
        user: { id: user.id, name: user.full_name, role: user.role, location: user.location || null },
      },
    });
  }
);

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/auth/refresh
// Accepts refresh token from the request body OR the cookie.
//
// ASE-2026-023 - a refresh token is spent exactly once.
//
// The token used to be a row that was mutated in place on every
// exchange, which meant:
//
//   * the exchange was a SELECT followed by an UPDATE with nothing in
//     between, so two requests that presented the same token at the
//     same moment both succeeded - one token, two sessions;
//   * a replay was indistinguishable from a forgery, because the spent
//     token was simply no longer in the table. A stolen token could be
//     replayed without the server being able to recognise it as a
//     replay, so the session it was cloned from could not be cut off.
//
// Now every exchange consumes the token (used_at) and mints a
// successor in the same family. The consumption and the check happen
// inside one transaction with the row locked, so the token can be spent
// once and only once.
//
// A token that is presented after it was spent is a replay. If the
// caller also holds a live session of their own - a browser that
// carries the newer cookie alongside an older copy of the token - the
// replay is treated as a stale duplicate and only that request is
// refused. Without such a sibling session the token is treated as
// stolen, and the whole family is revoked.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * How long a token that was just spent may be presented again before the
 * session it belongs to is treated as compromised.
 *
 * Two clients that exchange the same token at the same moment - two
 * tabs of the same browser, say - are not a thief, and cutting the
 * session off on a race would sign a legitimate user out for no reason.
 * A short window absorbs that race: the second presentation is refused,
 * but the session survives.
 *
 * A presentation outside the window is a different animal. The client
 * that made the first exchange has long since received its successor
 * token, so anybody presenting the old one again is holding a copy that
 * was never supposed to exist - and the whole family is cut off.
 *
 * REFRESH_REUSE_GRACE_MS tunes the window. 0 makes every replay a
 * compromise.
 */
function refreshReuseGraceMs(): number {
  const raw = Number(process.env.REFRESH_REUSE_GRACE_MS ?? 10000);
  return Number.isFinite(raw) && raw >= 0 ? raw : 10000;
}

/**
 * Is the caller holding a live session of their own account in
 * addition to the token they just presented?
 *
 * Used to tell a stale duplicate (the same session presented twice by
 * a client that kept an old copy) apart from a replay by somebody who
 * only has the token itself.
 */
async function hasLiveSiblingSession(
  conn: any,
  siblingToken: string | undefined,
  record: any,
): Promise<boolean> {
  if (!siblingToken) return false;

  const [rows] = await conn.query(
    `SELECT t.id, t.user_id, t.used_at, t.revoked_at, t.expires_at
       FROM refresh_tokens t
      WHERE t.token_hash = ?
      FOR UPDATE`,
    [hashRefreshToken(siblingToken)]
  ) as [any[], any];

  const sibling = rows[0];
  if (!sibling) return false;
  if (sibling.used_at || sibling.revoked_at) return false;
  if (new Date(sibling.expires_at) <= new Date()) return false;
  return sibling.user_id === record.user_id;
}

router.post("/refresh", async (req: Request, res: Response): Promise<void> => {
  const log = createLogger(req);

  const bodyToken   = (req.body as any)?.refreshToken;
  const cookieToken = req.cookies?.refresh_token;

  const bodyIsToken   = typeof bodyToken === "string" && bodyToken.length > 0;
  const cookieIsToken = typeof cookieToken === "string" && cookieToken.length > 0;

  // A token in the body is the credential the caller meant to present.
  // The cookie is the fallback for browsers, which send it automatically.
  const presented = bodyIsToken ? bodyToken : (cookieIsToken ? cookieToken : undefined);

  if (!presented) {
    res.status(400).json({ success: false, error: "Refresh token required" });
    return;
  }

  // The other credential the caller carried, if any. It is only ever
  // used as evidence that the caller holds a session of their own.
  const siblingToken = bodyIsToken && cookieIsToken && cookieToken !== presented
    ? cookieToken
    : undefined;

  const tokenHash = hashRefreshToken(presented);
  const conn = await pool.getConnection();

  try {
    await conn.beginTransaction();

    const [rows] = await conn.query(
      `SELECT t.id AS token_id, t.user_id, t.expires_at, t.family_id, t.used_at, t.revoked_at,
              u.username, u.full_name, u.role, u.active, u.deleted_at, u.session_epoch
         FROM refresh_tokens t
         JOIN staff_users u ON t.user_id = u.id
        WHERE t.token_hash = ?
        FOR UPDATE`,
      [tokenHash]
    ) as [any[], any];

    const record = rows[0];

    if (!record) {
      await conn.rollback();
      res.status(401).json({ success: false, error: "Invalid refresh token" });
      return;
    }

    if (record.revoked_at) {
      await conn.rollback();
      res.status(401).json({ success: false, error: "Refresh token revoked" });
      return;
    }

    // ── The token was already spent: this is a replay ─────────────────────
    if (record.used_at) {
      const spentAtMs = new Date(record.used_at).getTime();
      const ageMs     = Date.now() - spentAtMs;
      const graceMs   = refreshReuseGraceMs();
      // A token spent a moment ago may be the other half of a race
      // between two clients that presented it at the same time.
      const justSpent =
        Number.isFinite(spentAtMs) && ageMs >= -5000 && ageMs < graceMs;

      const duplicate = justSpent || (await hasLiveSiblingSession(conn, siblingToken, record));

      if (!duplicate) {
        // No live session of their own: assume the token was stolen and
        // cut off the whole family it belongs to.
        await conn.query(
          `UPDATE refresh_tokens SET revoked_at = NOW()
            WHERE family_id = ? AND revoked_at IS NULL`,
          [record.family_id || record.token_id]
        );
        await conn.commit();

        log.warn("Refresh token replay detected - token family revoked", {
          userId: record.user_id,
        });
        await audit(record.user_id, "REFRESH_REUSE", "refresh token replayed");

        res.status(401).json({
          success: false,
          error: "Refresh token has already been used. Please sign in again.",
        });
        return;
      }

      // A stale copy of a token the caller already rotated. Refuse this
      // request, but leave the session alone - the caller still holds a
      // live one.
      await conn.rollback();
      res.status(401).json({ success: false, error: "Refresh token has already been used." });
      return;
    }

    if (new Date(record.expires_at) <= new Date()) {
      await conn.query(`DELETE FROM refresh_tokens WHERE id = ?`, [record.token_id]);
      await conn.commit();
      res.status(401).json({ success: false, error: "Refresh token expired" });
      return;
    }

    if (!record.active || record.deleted_at) {
      await conn.rollback();
      res.status(401).json({ success: false, error: "Account deactivated" });
      return;
    }

    // ── Spend the token ───────────────────────────────────────────────────
    // This UPDATE is the single point of truth. Two requests that
    // present the same token at the same moment serialise on the row
    // lock above; exactly one of them changes a row here, and the other
    // finds nothing to change and is told the token was already used.
    const [spent] = await conn.query(
      `UPDATE refresh_tokens SET used_at = NOW()
        WHERE id = ? AND used_at IS NULL`,
      [record.token_id]
    ) as [any, any];

    if (!spent || spent.affectedRows === 0) {
      await conn.rollback();
      res.status(401).json({ success: false, error: "Refresh token has already been used." });
      return;
    }

    // ── Mint the successor ─────────────────────────────────────────────────
    const newTokens = issueTokens({
      id: record.user_id, username: record.username, role: record.role as any,
      epoch: Number(record.session_epoch ?? 0),
    });

    const newHash      = hashRefreshToken(newTokens.refreshToken);
    const newExpiresAt = new Date(Date.now() + 24 * 60 * 60 * 1_000); // 24 hours
    const newTokenId   = crypto.randomUUID();
    const familyId     = record.family_id || record.token_id;

    await conn.query(
      `INSERT INTO refresh_tokens (id, user_id, token_hash, expires_at, family_id, parent_id)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [newTokenId, record.user_id, newHash, newExpiresAt, familyId, record.token_id]
    );

    await conn.commit();

    // Reissue cookies
    res.cookie("access_token",  newTokens.accessToken,  ACCESS_COOKIE);
    res.cookie("refresh_token", newTokens.refreshToken, REFRESH_COOKIE);

    log.info("Token refreshed", { userId: record.user_id });

    // This body carries live session tokens — no cache may keep it.
    noStore(res);

    res.json({
      success: true,
      data: {
        token:        newTokens.accessToken,
        refreshToken: newTokens.refreshToken,
        user: { id: record.user_id, name: record.full_name, role: record.role },
      },
    });
  } catch (err) {
    await conn.rollback().catch(() => {});
    log.error("Token refresh failed", err);
    res.status(500).json({ success: false, error: "Internal server error" });
  } finally {
    conn.release();
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/auth/logout
// ─────────────────────────────────────────────────────────────────────────────
router.post("/logout", authenticate,
  async (req: Request, res: Response): Promise<void> => {
    const log  = createLogger(req);
    const user = req.user!;

    // Blocklist the access token JTI
    const expiresAt = new Date(Date.now() + 8 * 60 * 60 * 1_000);
    await pool.query(
      `INSERT INTO session_blocklist (jti, expires_at) VALUES (?, ?)
       ON DUPLICATE KEY UPDATE expires_at = VALUES(expires_at)`,
      [user.jti, expiresAt]
    );

    // Revoke the refresh token family — check cookie first, then body.
    //
    // A logout is meant to end THIS session, and the family is exactly
    // this session: the token that was presented and every token it was
    // rotated into. Revoking the family rather than the single row means
    // a copy of an old token from this session cannot be used to get
    // back in either.
    const incomingRefresh: string | undefined =
      req.cookies?.refresh_token ?? (req.body as any)?.refreshToken;

    if (incomingRefresh) {
      const tokenHash = hashRefreshToken(incomingRefresh);
      const [tokenRows] = await pool.query(
        `SELECT t.id AS token_id, t.family_id FROM refresh_tokens t
          WHERE t.token_hash = ? LIMIT 1`,
        [tokenHash]
      ) as [any[], any];

      const familyId = tokenRows[0]?.family_id || tokenRows[0]?.token_id;
      if (familyId) {
        await pool.query(
          `UPDATE refresh_tokens SET revoked_at = NOW()
            WHERE family_id = ? AND revoked_at IS NULL`,
          [familyId]
        );
      }
    }

    // Clear cookies for browser clients
    res.clearCookie("access_token",  CLEAR_OPTS);
    res.clearCookie("refresh_token", { ...CLEAR_OPTS, path: "/api/auth" });

    await audit(user.id, "LOGOUT", `jti=${user.jti}`);
    invalidateUserStatusCache(user.id);
    log.info("Staff logout", { userId: user.id });

    res.json({ success: true, data: { message: "Logged out successfully." } });
  }
);

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/auth/me
// Returns the current authenticated user profile.
// Works from cookie or Bearer token — useful for React app load rehydration.
// ─────────────────────────────────────────────────────────────────────────────
router.get("/me", authenticate,
  async (req: Request, res: Response): Promise<void> => {
    const log = createLogger(req);
    try {
      const [rows] = await pool.query(
        `SELECT id, username, full_name, role, email, phone, location, active,
                two_factor_enabled, created_at
         FROM staff_users
         WHERE id = ? AND active = true AND deleted_at IS NULL`,
        [req.user!.id]
      ) as [any[], any];

      if (!rows[0]) {
        res.status(401).json({ success: false, error: "User not found." });
        return;
      }

      res.json({ success: true, data: rows[0] });
    } catch (err) {
      log.error("Failed to fetch current user", err);
      res.status(500).json({ success: false, error: "Internal server error" });
    }
  }
);

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/auth/reset-password  (request)
// ─────────────────────────────────────────────────────────────────────────────
router.post("/reset-password", loginRateLimit, validate(ResetRequestSchema),
  async (req: Request, res: Response): Promise<void> => {
    const log      = createLogger(req);
    const username = sanitizeInput((req.body as { username: string }).username);
    const MSG      = { success: true, data: { message: "If the account exists, a Telegram message will be sent." } };

    const [rows] = await pool.query(
      `SELECT id, phone FROM staff_users WHERE username = ? AND active = true`, [username]
    ) as [any[], any];
    const user = rows[0];
    if (!user?.phone) { res.json(MSG); return; }

    const normalizedUsername = username.toLowerCase().replace("@", "");
    const [tRows] = await pool.query(
      `SELECT chat_id FROM telegram_users WHERE username = ?`, [normalizedUsername]
    ) as [any[], any];
    if (!tRows[0]?.chat_id) { res.json(MSG); return; }

    const token = generateResetToken(user.id);
    try {
      await fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
        method:  "POST",
        headers: { "Content-Type": "application/json" },
        body:    JSON.stringify({
          chat_id:    tRows[0].chat_id,
          text:       `Your Asella reset code: \`${token}\``,
          parse_mode: "Markdown",
        }),
      });
    } catch (err) {
      log.error("Telegram reset send failed", err);
    }

    await audit(username, "RESET_REQUEST", "reset token issued");
    res.json(MSG);
  }
);

// ─────────────────────────────────────────────────────────────────────────────
// PUT /api/auth/reset-password  (confirm)
// ─────────────────────────────────────────────────────────────────────────────
router.put("/reset-password", validate(ResetConfirmSchema),
  async (req: Request, res: Response): Promise<void> => {
    const log = createLogger(req);
    const { token, new_password } = req.body as { token: string; new_password: string };

    // ── The token is checked before it is looked up ──────────────────
    //
    // The order used to be the other way round: a SELECT for "has this
    // token been used" came first, and the signature was verified after
    // it. A token that was never valid still got a row, and the answer
    // to "was this token used?" was given before the server had looked
    // at the token at all.
    let userId: string;
    try { userId = verifyResetToken(token); }
    catch (err: unknown) {
      res.status(400).json({ success: false, error: err instanceof Error ? err.message : "Invalid token" });
      return;
    }

    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");

    // ── The token is consumed with ONE statement ─────────────────────
    //
    // The check and the write used to be two statements: a SELECT that
    // asked whether the token had been used, and then the INSERT that
    // recorded it. Two presentations of the same token that arrived at
    // the same moment both passed the SELECT, and both went on to
    // change the password - the second one with whatever password the
    // sender chose.
    //
    // INSERT IGNORE is the whole check: the row is inserted, or it is
    // already there. The affected row count IS the decision, so two
    // concurrent presentations cannot both win.
    //
    // The table has always been the record (the in-process set it
    // replaced is gone - ASE-2026-021); this makes the claim it makes
    // true under concurrency.
    const expiresAt = new Date(Date.now() + 15 * 60 * 1_000);
    const [consumed] = await pool.query(
      `INSERT IGNORE INTO used_reset_tokens (token_hash, user_id, expires_at)
       VALUES (?, ?, ?)`,
      [tokenHash, userId, expiresAt]
    ) as [any, any];

    if (consumed.affectedRows === 0) {
      res.status(400).json({ success: false, error: "Token already used" });
      return;
    }

    // The consumed rows are kept for as long as a token could still be
    // presented, and no longer: the table is a replay ledger, not an
    // archive. The cleanup runs on this path, which is rare enough.
    await pool.query(
      `DELETE FROM used_reset_tokens WHERE expires_at < NOW() LIMIT 100`
    ).catch(() => { /* a full table must not fail a reset */ });

    const hash = await bcrypt.hash(new_password, 12);
    const [result] = await pool.query(
      `UPDATE staff_users SET password_hash = ?, updated_at = NOW()
       WHERE id = ? AND active = true`,
      [hash, userId]
    ) as [any, any];

    if (result.affectedRows === 0) {
      res.status(404).json({ success: false, error: "User not found" });
      return;
    }

    // Revoke every session of this account - the refresh tokens AND the
    // access tokens that were already handed out (ASE-2026-018).
    await revokeUserSessions(userId);

    await audit(userId, "RESET_CONFIRM", "password changed via token");
    log.info("Password reset confirmed", { userId });
    res.json({ success: true, data: { message: "Password updated successfully." } });
  }
);

// ─────────────────────────────────────────────────────────────────────────────
// PATCH /api/auth/change-password
//
// ASE-2026-018 - changing the password revokes the sessions that were
// already handed out.
//
// The old behaviour deleted the refresh tokens and stopped there. The
// access tokens were left alone, so a stolen access token kept working
// for up to another hour: a person who changes their password because
// they believe the credential may be compromised is exactly the person
// who needs the old sessions to die.
//
// Now the account's session epoch moves on, which refuses every access
// token that was minted before the change. The caller is not left in
// the dark: the response carries a freshly minted session for THIS
// request, so the device that changed the password stays signed in and
// every other device is signed out.
// ─────────────────────────────────────────────────────────────────────────────
router.patch("/change-password", authenticate,
  async (req: Request, res: Response): Promise<void> => {
    const log = createLogger(req);
    const user = req.user!;
    const { current_password, new_password } = req.body;

    if (!current_password || !new_password || new_password.length < 8) {
      res.status(400).json({ success: false, error: "Invalid input. New password must be at least 8 characters." });
      return;
    }

    const [rows] = await pool.query(
      `SELECT password_hash FROM staff_users WHERE id = ? AND active = true AND deleted_at IS NULL`,
      [user.id]
    ) as [any[], any];

    const dbUser = rows[0];
    if (!dbUser) {
      res.status(404).json({ success: false, error: "User not found" });
      return;
    }

    const valid = await bcrypt.compare(current_password, dbUser.password_hash);
    if (!valid) {
      res.status(401).json({ success: false, error: "Incorrect current password" });
      return;
    }

    const hash = await bcrypt.hash(new_password, 12);
    await pool.query(
      `UPDATE staff_users SET password_hash = ?, updated_at = NOW() WHERE id = ?`,
      [hash, user.id]
    );

    // Cut every session of this account: the refresh tokens and the
    // access tokens alike.
    await revokeUserSessions(user.id);

    // ...and hand this one device a new session, so the person who just
    // proved they know the password is not signed out of the browser
    // they are using.
    const [afterRows] = await pool.query(
      `SELECT username, full_name, role, session_epoch FROM staff_users WHERE id = ?`,
      [user.id]
    ) as [any[], any];
    const me = afterRows[0];
    if (!me) {
      res.status(404).json({ success: false, error: "User not found" });
      return;
    }

    const { accessToken, refreshToken } = await issueSessionTokens({
      id: user.id, username: me.username, role: me.role as any,
      sessionEpoch: Number(me.session_epoch ?? 0),
    });

    res.cookie("access_token",  accessToken,  ACCESS_COOKIE);
    res.cookie("refresh_token", refreshToken, REFRESH_COOKIE);

    await audit(user.id, "PASSWORD_CHANGED", "password changed by user");
    log.info("User changed their password", { userId: user.id });

    // This body carries live session tokens — no cache may keep it.
    noStore(res);

    res.json({
      success: true,
      data: {
        message: "Password changed successfully. All other sessions have been signed out.",
        token: accessToken,
        refreshToken,
        user: { id: user.id, name: me.full_name, role: me.role },
      },
    });
  }
);

export default router;
