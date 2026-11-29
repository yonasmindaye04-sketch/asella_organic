/**
 * src/middleware/auth.ts
 * Asella Organic — JWT Authentication + Role Guard Middleware (MySQL)
 *
 * Changes from v2:
 *   + authenticate() now reads the JWT from the `access_token` HttpOnly cookie
 *     FIRST, and falls back to the Authorization: Bearer header if absent.
 *     → Browser clients using cookies work automatically.
 *     → Existing API / Postman / mobile clients using Bearer are unaffected.
 *   + Re-checks user active status and deletion status with a short (30s)
 *     in-memory LRU cache to instantly invalidate deactivated users without
 *     hitting the DB on every single request (F-10).
 *
 * Usage:
 *   router.get("/orders",   authenticate, authorise("admin","manager"), handler)
 *   router.post("/orders",  authenticate, handler)   // any logged-in role
 */

import { Request, Response, NextFunction } from "express";
import pool   from "../config/db.js";
import crypto from "crypto";
import { LRUCache } from "lru-cache";
import { signJwt, verifyJwt, resolveTokenAudience } from "../config/jwtSecret.js";

// ── Types ─────────────────────────────────────────────────────────────────────

export interface TokenPayload {
  id:       string;
  username: string;
  role:     "admin" | "manager" | "employee" | "affiliate" | "delivery" | "vendor" | "call_center" | "store_manager" | "tech_support";
  jti:      string;
  /**
   * Who minted the token (ASE-2026-027).
   *
   * Optional only for the reading: a token minted before this change
   * carries no `iss`, and it is refused for that reason alone - see
   * resolveSession().
   */
  iss?:     string;
  /**
   * What the token is for (ASE-2026-027).
   */
  aud?:     string | string[];
  /**
   * The session epoch of the account when this token was minted.
   *
   * Optional because tokens minted before ASE-2026-018 carry no epoch
   * claim. Those are read as epoch 0, which is what a fresh account
   * has, so a deploy does not sign anybody out - but the first
   * password change moves the account to epoch 1 and every token that
   * predates it stops working.
   */
  epoch?:   number;
}

/**
 * The claims a token is minted with. Unlike TokenPayload - which
 * describes a token that came back from the wire, and may predate the
 * epoch claim - these are the claims the application is issuing, so the
 * epoch is required: a token cannot be minted without saying which
 * generation of the account's sessions it belongs to.
 */
export type SessionClaims = Omit<TokenPayload, "jti" | "epoch"> & { epoch: number };

interface UserStatusCacheEntry {
  exists: boolean;
  active: boolean;
  role: TokenPayload["role"];
  /**
   * The account's session epoch at the time the entry was cached. A
   * token minted before a password change carries an older epoch and
   * is refused.
   */
  tokenEpoch: number;
  /**
   * The cache generation this entry was read in. See statusCacheGeneration.
   */
  generation: number;
}

declare global {
  namespace Express {
    interface Request {
      user?:      TokenPayload;
      requestId:  string;           // set by requestId middleware
    }
  }
}

// ── In-Memory Active Status Cache (30s TTL) ───────────────────────────────────

export const userStatusCache = new LRUCache<string, UserStatusCacheEntry>({
  max: 1000,
  ttl: 1000 * 30, // 30 seconds
});

/**
 * Generation counter for the status cache.
 *
 * Deleting one entry is not enough. A request that read the account
 * BEFORE a change (a password change, a deactivation) can put its
 * stale reading back into the cache AFTER the change invalidated it -
 * the read and the write are not one atomic step. The account would
 * then look unchanged for the rest of the cache's 30 second lifetime.
 *
 * Every entry carries the generation it was read in, and a generation
 * bump retires every entry at once. A stale reading that lands after
 * the bump is retired with it, so the next request reads the account
 * again. The cost is one extra indexed read per account after a
 * change - which is exactly when a fresh reading matters.
 */
let statusCacheGeneration = 0;

export function invalidateUserStatusCache(userId?: string): void {
  statusCacheGeneration++;
  if (userId) {
    userStatusCache.delete(userId);
  } else {
    userStatusCache.clear();
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Verify a token.
 *
 * Rotation-aware: accepts either the current secret or JWT_SECRET_PREVIOUS
 * (during a rotation window). The rules — including the rule that an
 * EXPIRED token is never rescued by the previous secret — live in
 * src/config/jwtSecret.ts so the verifier and the issuer agree.
 */
function verifyToken(token: string): TokenPayload {
  return verifyJwt<TokenPayload>(token);
}

// ── authenticate ──────────────────────────────────────────────────────────────

/**
 * Reads the raw access token from the request, in the same order authenticate
 * uses:
 *   1. `access_token` HttpOnly cookie (browser / cookie-auth clients)
 *   2. `Authorization: Bearer <token>` header (API / mobile / Postman clients)
 *
 * Exported so middleware that runs BEFORE the per-route authenticate() can
 * still work out who the caller is. The idempotency middleware needs this:
 * it is mounted app-wide, ahead of the routers, so req.user is not populated
 * yet when it runs, and without a caller it cannot scope an idempotency key
 * to anything but "everybody on the internet".
 */
export function extractAccessToken(req: Request): string | undefined {
  const cookieToken = req.cookies?.access_token;
  if (cookieToken) return cookieToken;

  const authHeader = req.headers.authorization;
  if (authHeader?.startsWith("Bearer ")) return authHeader.slice(7);

  return undefined;
}

/**
 * Reads the JWT from:
 *   1. `access_token` HttpOnly cookie (browser / cookie-auth clients)
 *   2. `Authorization: Bearer <token>` header (API / mobile / Postman clients)
 *
 * Populates req.user on success.
 */
type SessionResolution =
  | { ok: true; payload: TokenPayload }
  | { ok: false; status: number; error: string };

/**
 * Turns a bearer token into a session.
 *
 * Shared by authenticate() and authenticateOptional() so the two cannot
 * drift apart — a token that is valid for one is valid for the other.
 */
async function resolveSession(token: string): Promise<SessionResolution> {
  let payload: TokenPayload;
  try {
    payload = verifyToken(token);
  } catch (err: any) {
    const message =
      err.name === "TokenExpiredError"
        ? "Session expired. Please log in again."
        : "Invalid token.";
    return { ok: false, status: 401, error: message };
  }

  // ── Who minted this token, and what is it for? (ASE-2026-027) ─────
  //
  // A signature only proves that the holder of the signing secret
  // minted the token. It says nothing about WHERE it was minted or
  // WHAT it was minted for, so a token from another environment that
  // shares the secret worked here, and a token issued for one audience
  // worked at every place that secret is used.
  //
  // The claims are checked, not just read. A token without them is
  // refused as well: it was minted before the claims existed, and the
  // client recovers silently - the refresh call the frontend already
  // makes on a 401 hands out a token that carries them.
  const { issuer, audience } = resolveTokenAudience();

  if (payload.iss !== issuer) {
    return { ok: false, status: 401, error: "Invalid token." };
  }

  const audiences = Array.isArray(payload.aud)
    ? payload.aud
    : typeof payload.aud === "string"
      ? [payload.aud]
      : [];

  if (!audiences.includes(audience)) {
    return { ok: false, status: 401, error: "Invalid token." };
  }

  // Check session blocklist (revoked on logout)
  try {
    const [rows] = await pool.query(
      `SELECT 1 FROM session_blocklist
       WHERE jti = ? AND expires_at > NOW()
       LIMIT 1`,
      [payload.jti]
    ) as [any[], any];

    if (rows.length > 0) {
      return { ok: false, status: 401, error: "Session has been revoked." };
    }
  } catch {
    // If table doesn't exist yet, proceed — non-blocking
  }

  // Re-check user active & deletion status in DB with 30s LRU cache (F-10)
  let status = userStatusCache.get(payload.id);
  try {
    if (status && status.generation !== statusCacheGeneration) {
      // Read before a change that has since happened - do not trust it.
      status = undefined;
    }

    if (!status) {
      const generationAtRead = statusCacheGeneration;
      const [userRows] = await pool.query(
        `SELECT active, deleted_at, role, session_epoch FROM staff_users WHERE id = ? LIMIT 1`,
        [payload.id]
      ) as [any[], any];

      if (userRows.length === 0) {
        status = { exists: false, active: false, role: payload.role, tokenEpoch: 0, generation: generationAtRead };
      } else {
        const u = userRows[0];
        status = {
          exists: true,
          active: Boolean(u.active) && u.deleted_at === null,
          role: u.role,
          tokenEpoch: Number(u.session_epoch ?? 0),
          generation: generationAtRead,
        };
      }
      userStatusCache.set(payload.id, status);
    }

    if (!status.exists || !status.active) {
      return { ok: false, status: 401, error: "Account is inactive or has been disabled." };
    }

    // Keep payload role synchronized in memory if role changed in DB
    if (status.role && status.role !== payload.role) {
      payload.role = status.role;
    }
  } catch (err) {
    console.error("[authenticate] Error verifying user status:", err);
  }

  // ASE-2026-018 — session epoch. The token says which generation of
  // the account's sessions it was minted in; the account says which
  // generation is current. A password change moves the account forward
  // one generation, and every access token from an earlier generation
  // is refused from the next request onwards.
  //
  // The epoch rides in the same cached row as the active flag, so this
  // costs no extra query. A password change invalidates that cache
  // entry, so in the single-process deployment this codebase ships,
  // the revocation takes effect on the very next request.
  if (status) {
    const tokenEpoch = Number(payload.epoch ?? 0);
    if (tokenEpoch !== status.tokenEpoch) {
      return {
        ok: false,
        status: 401,
        error: "Session has been revoked. Please sign in again.",
      };
    }
  }

  return { ok: true, payload };
}

export async function authenticate(
  req:  Request,
  res:  Response,
  next: NextFunction
): Promise<void> {
  const token = extractAccessToken(req);

  if (!token) {
    res.status(401).json({ success: false, error: "Unauthorized: no token" });
    return;
  }

  const session = await resolveSession(token);
  if (!session.ok) {
    res.status(session.status).json({ success: false, error: session.error });
    return;
  }

  req.user = session.payload;
  next();
}

/**
 * Optional authentication — populates req.user when the caller presents a
 * usable token and leaves it unset otherwise.
 *
 * For routes that are public but answer differently to staff: the public
 * catalogue returns the exact stock only to an authenticated member of
 * staff, for instance. A missing token is not an error on such a route.
 *
 * A token that cannot be used is also not an error here. On a public
 * route it only means "treat this caller as anonymous" — a stale cookie
 * in a customer's browser must not take the shop down. The routes that
 * require a session keep using authenticate(), which still answers 401.
 */
export async function authenticateOptional(
  req:  Request,
  _res: Response,
  next: NextFunction
): Promise<void> {
  const token = extractAccessToken(req);

  if (!token) {
    next();
    return;
  }

  try {
    const session = await resolveSession(token);
    if (session.ok) {
      req.user = session.payload;
    }
  } catch {
    // An unusable token on a public route means "anonymous", nothing more.
  }

  next();
}

// ── authorise ─────────────────────────────────────────────────────────────────

/**
 * Role guard — always use AFTER authenticate.
 * Empty roles array = any authenticated user is allowed.
 *
 * Access is decided ONLY by the role list passed at the call site.
 *
 * There used to be an exception here: tech_support returned next()
 * before the requested roles were ever compared, so a tech_support
 * account passed EVERY guarded route in the application — including
 * `authorise("admin")` on staff administration, agent referrals and
 * expense deletion.
 *
 * That was not a permission, it was an omission, and it chained into
 * full privilege escalation. require2FA only challenges accounts that
 * have 2FA switched on, so a tech_support account with 2FA off could
 * reach POST /api/staff (2FA required, but nothing to challenge) and
 * create a brand new admin account in one request — then use it.
 *
 * tech_support is now an ordinary least-privilege role. It reaches the
 * read-only surfaces support engineers actually need by being listed
 * explicitly on those routes, and nothing else. See the capability
 * summary in the PR description for the exact list.
 */
export function authorise(...roles: string[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ success: false, error: "Unauthorized" });
      return;
    }

    if (roles.length > 0 && !roles.includes(req.user.role)) {
      res.status(403).json({
        success: false,
        error: `Forbidden: requires one of [${roles.join(", ")}]`,
      });
      return;
    }
    next();
  };
}

// ── Token issuers ─────────────────────────────────────────────────────────────

export function issueToken(
  payload:   SessionClaims,
  expiresIn  = "7d"
): string {
  const jti = crypto.randomBytes(16).toString("hex");
  return signJwt({ ...payload, jti }, { expiresIn } as any);
}

export function issueTokens(
  payload: SessionClaims
): { accessToken: string; refreshToken: string; jti: string } {
  const jti         = crypto.randomBytes(16).toString("hex");
  const { issuer, audience } = resolveTokenAudience();

  // The token says who minted it and what it is for (ASE-2026-027). A
  // token without those claims works anywhere the secret does, which is
  // exactly what the claims are there to prevent.
  const accessToken  = signJwt(
    { ...payload, jti, iss: issuer, aud: audience },
    { expiresIn: "1h" } as any,
  );
  const refreshToken = crypto.randomBytes(40).toString("hex");
  return { accessToken, refreshToken, jti };
}

// ── Session issuers ───────────────────────────────────────────────────────────

/**
 * Mint a session for an account and store its refresh token.
 *
 * The refresh token is opaque: the client keeps the random string and the
 * database only ever sees the digest of it. The token is the root of a
 * family, so the whole chain it is rotated into can be revoked in one
 * statement (ASE-2026-023).
 *
 * Used by every place that signs somebody in - the staff login and the
 * affiliate portal login - so the two cannot drift apart.
 */
export async function issueSessionTokens(owner: {
  id: string;
  username: string;
  role: TokenPayload["role"];
  sessionEpoch: number;
}): Promise<{ accessToken: string; refreshToken: string }> {
  const { accessToken, refreshToken } = issueTokens({
    id: owner.id,
    username: owner.username,
    role: owner.role,
    epoch: owner.sessionEpoch,
  });

  const tokenHash  = crypto.createHash("sha256").update(refreshToken).digest("hex");
  const expiresAt  = new Date(Date.now() + 24 * 60 * 60 * 1_000); // 24 hours
  const tokenId    = crypto.randomUUID();
  const familyId   = crypto.randomUUID();

  await pool.query(
    `INSERT INTO refresh_tokens (id, user_id, token_hash, expires_at, family_id)
     VALUES (?, ?, ?, ?, ?)`,
    [tokenId, owner.id, tokenHash, expiresAt, familyId]
  );

  return { accessToken, refreshToken };
}

// ── Session revocation ───────────────────────────────────────────────────────

/**
 * Cut every session of an account, live ones included.
 *
 * Called whenever a credential changes - the account's own password
 * change, an administrator resetting somebody's password, a reset
 * through the recovery flow. Three things happen:
 *
 *   1. The session epoch is incremented. Every access token that was
 *      already minted carries the old epoch, so the very next request
 *      with one of those tokens is refused. This is what makes ASE-2026-018
 *      - "changing the password does not revoke the access tokens that
 *      were already handed out" - go away.
 *   2. Every refresh token of the account is deleted, so no session can
 *      be renewed either.
 *   3. The cached account status is dropped, so the new epoch is what
 *      the next request reads.
 *
 * The caller that changed the password can mint itself a fresh session
 * afterwards (see routes/auth.ts) - that caller's old token is revoked
 * like everybody else's, and it is handed a new one in the same
 * response.
 */
export async function revokeUserSessions(userId: string): Promise<void> {
  await pool.query(
    `UPDATE staff_users SET session_epoch = session_epoch + 1, updated_at = NOW()
     WHERE id = ?`,
    [userId]
  );

  await pool.query(`DELETE FROM refresh_tokens WHERE user_id = ?`, [userId]);

  invalidateUserStatusCache(userId);
}
