/**
 * src/middleware/rateLimit.ts
 * Asella Organic — Rate Limiting Middleware
 *
 * Two-tier rate limiting:
 *   - For UNAUTHENTICATED requests: key on IP (the existing behavior).
 *   - For AUTHENTICATED requests:    key on `user:<id>` (per-user).
 *
 * This solves the "multiple users behind one corporate NAT share one
 * bucket" problem. The IP key is the fallback when auth isn't present
 * (e.g. /api/auth/login before login).
 *
 * Which tier applies depends on the limiter, because the limiters guard
 * different things:
 *   - `generalRateLimit` and `smsSendRateLimit` count per user. `generalRateLimit`
 *     is the dashboard's read budget: one staff member hammering the Order
 *     Tracking screen must not spend the budget of every colleague on the
 *     same office connection. `smsSendRateLimit` already ran after
 *     `authenticate`, so it was always per-user.
 *   - `loginRateLimit`, `orderRateLimit`, `uploadRateLimit` and
 *     `orderTrackRateLimit` stay keyed on the IP. They guard unauthenticated
 *     public surfaces, and a cap that can be sidestepped by rotating
 *     accounts is not a cap.
 */

import { Request, Response, NextFunction } from "express";
import { LRUCache } from "lru-cache";
import { createClient } from "redis";
import { verifyJwt } from "../config/jwtSecret.js";

let redisClient: ReturnType<typeof createClient> | null = null;

if (process.env.REDIS_URL) {
  redisClient = createClient({ url: process.env.REDIS_URL });
  redisClient.connect().catch((err: any) => console.error("[Redis] Rate limit connection error:", err));
}

/**
 * A counter bucket with an absolute window end.
 *
 * The window is FIXED, not sliding: the expiry is set when the bucket is
 * created and never extended. A sliding TTL would mean that a client which
 * keeps polling (the dashboard polls notifications every minute) refreshes
 * the bucket forever and can never escape a 429 it has already triggered.
 */
interface RateBucket {
  count: number;
  expiresAt: number;
}

function makeCache(ttlMs: number) {
  return new LRUCache<string, RateBucket>({ max: 10_000, ttl: ttlMs });
}

async function check(
  cache: LRUCache<string, RateBucket>,
  prefix: string,
  key: string,
  max: number,
  ttlMs: number
): Promise<boolean> {
  if (redisClient && redisClient.isReady) {
    const fullKey = `ratelimit:${prefix}:${key}`;
    try {
      const current = await redisClient.incr(fullKey);
      if (current === 1) {
        await redisClient.pExpire(fullKey, ttlMs);
      }
      return current <= max;
    } catch (err) {
      console.error("[Redis] rate limit error, falling back to memory:", err);
      // Fall through to memory cache
    }
  }

  // Memory fallback — fixed window
  const now = Date.now();
  const existing = cache.get(key);
  let bucket: RateBucket;

  if (!existing || existing.expiresAt <= now) {
    bucket = { count: 1, expiresAt: now + ttlMs };
  } else {
    bucket = { count: existing.count + 1, expiresAt: existing.expiresAt };
  }

  cache.set(key, bucket, { ttl: ttlMs });
  return bucket.count <= max;
}

/**
 * The client address a rate-limit bucket is keyed on.
 *
 * ASE-2026-010: this used to read `x-forwarded-for` directly and take its
 * FIRST entry. That entry is chosen by the caller, so every request could
 * carry a different one and land in a different bucket — which switched the
 * rate limiters off. The login limiter allows 10 attempts per 5 minutes per
 * bucket, so with a header the caller could try unlimited passwords.
 *
 * `req.ip` is the address Express computes under the app's single
 * `trust proxy` policy (see app.ts). Behind Cloudflare with TRUST_PROXY=1
 * that is the client address Cloudflare recorded, not the caller's claim;
 * with TRUST_PROXY=0 it is the socket address. Either way the caller
 * cannot choose it.
 */
function getIp(req: Request): string {
  return req.ip || req.socket.remoteAddress || "unknown";
}

/**
 * Resolve the authenticated staff id for rate-limit keying, if any.
 *
 * `generalRateLimit` is mounted in app.ts BEFORE the routers, so the
 * route-level `authenticate` middleware has not run yet and `req.user` is
 * always undefined there. That made the per-user tier of this limiter
 * unreachable: every authenticated staff member shared the single IP
 * bucket of whatever network they were on.
 *
 * That matters in production: the dashboard is used from a shared office
 * network and from mobile hotspots, so one staff member reloading the
 * Order Tracking screen could exhaust the bucket for everybody else and
 * hand them a 429 instead of their order list.
 *
 * The token is verified statelessly with the same verifier `authenticate`
 * uses, so this costs one signature check and no database round trip. A
 * missing, malformed or expired token simply falls back to the IP key —
 * the request is rejected with 401 by `authenticate` a moment later
 * anyway.
 */
function getAuthenticatedUserId(req: Request): string | undefined {
  // Already populated when a limiter is mounted after `authenticate`.
  const user = (req as any).user as { id?: string } | undefined;
  if (user && typeof user.id === "string" && user.id.length > 0) {
    return user.id;
  }

  // Cookie (browser) first, then Bearer header (API clients) — the same
  // precedence `authenticate` uses.
  let token: string | undefined = req.cookies?.access_token;
  if (!token) {
    const authHeader = req.headers.authorization;
    if (authHeader?.startsWith("Bearer ")) token = authHeader.slice(7);
  }
  if (!token) return undefined;

  try {
    const payload = verifyJwt<{ id?: string }>(token);
    if (typeof payload.id === "string" && payload.id.length > 0) return payload.id;
  } catch {
    // Invalid or expired token — fall back to the IP key. `authenticate`
    // will reject the request with 401 regardless.
  }
  return undefined;
}

/**
 * Build a stable per-request key.
 *
 * `perUser` decides which axis the budget is counted on:
 *
 *   - `true`  — the actor is the signed-in staff member, so the budget is
 *               counted per account. Used by `generalRateLimit`, which
 *               exists to keep one dashboard session from flooding the
 *               API. Counting it per IP punished every co-worker on the
 *               same office connection for one person's activity.
 *   - `false` — the actor is the network origin, so the budget stays on
 *               the IP. Used by the limiters that guard abuse of a
 *               *public* surface (login attempts, receipt uploads, order
 *               creation, public order tracking). Those endpoints are
 *               reachable without a session, so keying them on a token
 *               would let anyone holding one account sidestep the cap by
 *               rotating accounts — the very thing the cap exists to
 *               prevent.
 */
function getRateLimitKey(req: Request, perUser: boolean): string {
  if (perUser) {
    const userId = getAuthenticatedUserId(req);
    if (userId) return `user:${userId}`;
  }
  return `ip:${getIp(req)}`;
}

const generalCache = makeCache(60 * 1_000);
const loginCache   = makeCache(5 * 60 * 1_000);
/**
 * The affiliate portal has its own login bucket (ASE-2026-019).
 *
 * It is a separate door: the affiliate accounts and the staff accounts
 * are different populations, and a shared bucket would let a run of
 * guesses against one of them spend the budget of the other.
 */
const affiliateLoginCache = makeCache(5 * 60 * 1_000);
const orderCache   = makeCache(5 * 60 * 1_000);  // 5 minutes for order creation

export async function generalRateLimit(req: Request, res: Response, next: NextFunction): Promise<void> {
  const allowed = await check(generalCache, "general", getRateLimitKey(req, true), 600, 60 * 1_000);
  if (!allowed) {
    res.status(429).json({ success: false, error: "Too many requests. Try again in a minute." });
    return;
  }
  next();
}

export async function loginRateLimit(req: Request, res: Response, next: NextFunction): Promise<void> {
  const allowed = await check(loginCache, "login", getRateLimitKey(req, false), 10, 5 * 60 * 1_000);
  if (!allowed) {
    res.status(429).json({ success: false, error: "Too many login attempts. Wait 5 minutes." });
    return;
  }
  next();
}

export async function affiliateLoginRateLimit(req: Request, res: Response, next: NextFunction): Promise<void> {
  const allowed = await check(affiliateLoginCache, "affiliate-login", getRateLimitKey(req, false), 10, 5 * 60 * 1_000);
  if (!allowed) {
    res.status(429).json({ success: false, error: "Too many login attempts. Wait 5 minutes." });
    return;
  }
  next();
}

export async function orderRateLimit(req: Request, res: Response, next: NextFunction): Promise<void> {
  const allowed = await check(orderCache, "order", getRateLimitKey(req, false), 10, 5 * 60 * 1_000);
  if (!allowed) {
    res.status(429).json({ success: false, error: "Too many orders. Maximum 10 orders per 5 minutes." });
    return;
  }
  next();
}

/**
 * Receipt-upload limiter.
 *
 * POST /api/upload/receipt is deliberately UNAUTHENTICATED — it is the
 * customer uploading proof of payment during checkout, so it cannot require a
 * session. That makes it an unauthenticated write of up to 5 MB into the
 * account's web root, which the general 600/min bucket does not meaningfully
 * constrain (~3 GB/min from one address).
 *
 * 10 per 5 minutes per IP leaves ample room for a customer retrying a receipt
 * and for staff bulk-entry, and caps the abuse at ~10 MB per 5 minutes.
 */
/**
 * Public order tracking limiter.
 * 30 requests per 15 minutes per IP to prevent order ID enumeration and protect customer PII.
 */
const trackCache = makeCache(15 * 60 * 1_000);

export async function orderTrackRateLimit(req: Request, res: Response, next: NextFunction): Promise<void> {
  const allowed = await check(trackCache, "track", getRateLimitKey(req, false), 30, 15 * 60 * 1_000);
  if (!allowed) {
    res.status(429).json({
      success: false,
      error: "Too many tracking requests. Please wait a few minutes and try again.",
    });
    return;
  }
  next();
}

const uploadCache = makeCache(5 * 60 * 1_000);

export async function uploadRateLimit(req: Request, res: Response, next: NextFunction): Promise<void> {
  const allowed = await check(uploadCache, "upload", getRateLimitKey(req, false), 10, 5 * 60 * 1_000);
  if (!allowed) {
    res.status(429).json({
      success: false,
      error: "Too many uploads. Please wait a few minutes and try again.",
    });
    return;
  }
  next();
}

/**
 * SMS send limiter.
 *
 * Every endpoint that spends real money needs its own budget rather than the
 * shared 600/minute general bucket. POST /api/sms/send-test enqueues a
 * genuine message on every call, so under the general limit a single admin
 * session — or a stolen one — could queue 600 messages a minute. The daily
 * cost ceiling (SMS_MAX_DAILY_COST_ETB) would eventually stop the bleeding,
 * but that is hours of spend and outbound SMS to real handsets in the
 * meantime.
 *
 * 20 per 10 minutes is ample for a technician confirming an API key and a
 * number format, and is not reachable by accident. Dispatch, the expensive
 * operation, keeps its own controls: 2FA, a typed confirmation phrase, and
 * the per-campaign and per-day cost ceilings.
 */
const smsCache = makeCache(10 * 60 * 1_000);

export async function smsSendRateLimit(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const allowed = await check(smsCache, "sms-send", getRateLimitKey(req, true), 20, 10 * 60 * 1_000);
  if (!allowed) {
    res
      .status(429)
      .json({ success: false, error: "Too many SMS sends. Wait a few minutes and try again." });
    return;
  }
  next();
}