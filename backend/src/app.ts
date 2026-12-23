/**
 * src/app.ts
 * Asella Organic — Express Application (MySQL)
 *
 * Changes from v2:
 *   + cookie-parser        — reads HttpOnly cookies for optional cookie-based auth
 *   + requestId middleware — attaches x-request-id UUID to every request/response
 *   + /api/staff router    — staff management + 2FA setup/verify endpoints
 *   + CORS allowedHeaders  — added x-2fa-token and x-request-id
 */

import express, { Request, Response, NextFunction } from "express";
import cors from "cors";
import cookieParser from "cookie-parser";
import { authenticate } from "./middleware/auth.js";
import path from "path";

import helmet from "helmet";
import { generalRateLimit } from "./middleware/rateLimit.js";
import { requestId }        from "./middleware/requestId.js";
import { idempotencyMiddleware } from "./middleware/idempotency.js";
import { isBodyParseError, describeBodyParseError } from "./middleware/uploadError.js";
import { redactResponse } from "./middleware/redactResponse.js";
import { safeJson } from "./lib/redact.js";
import { logger, createLogger } from "./lib/logger.js";
import { isApplicationRoute } from "./lib/spaRoutes.js";
import compression from "compression";
import imageRoutes from "./routes/images.js";


import authRoutes     from "./routes/auth.js";
import orderRoutes    from "./routes/orders.js";
import productRoutes  from "./routes/products.js";
import referralRoutes from "./routes/referrals.js";
import telegramRoutes from "./routes/telegram.js";
import stockRoutes    from "./routes/stock.js";
import uploadRoutes   from "./routes/upload.js";
import staffRoutes          from "./routes/staff.js";
import vendorOrderRoutes   from "./routes/vendor-orders.js";
import notificationRoutes  from "./routes/notification.js";
import appointmentRoutes   from "./routes/appointments.js";
import adminRoutes          from "./routes/admin.js";
import expenseRoutes        from "./routes/expenses.js";
import videoRoutes          from "./routes/videos.js";
import mediaRoutes          from "./routes/media.js";
import receiptsRouter, { handleReceiptDownload } from "./routes/receipts.js";
import reportRoutes         from "./routes/reports.js";
import storeReportRoutes    from "./routes/store-report.js";
import customerRoutes       from "./routes/customers.js";
import smsRoutes            from "./routes/sms.js";
import callcenterRoutes     from "./routes/callcenter.js";
import performanceRoutes   from "./routes/performance.js";
import messagesRoutes      from "./routes/messages.js";
import promotionRoutes     from "./routes/promotions.js";
import affiliatePortalRoutes, { publicAffiliateRouter } from "./routes/affiliatePortal.js";

const app = express();

// @ts-expect-error: csp-config is a commonjs file without types
import cspConfig from "../../csp-config.js";

// ── 0. Trust proxy ────────────────────────────────────────────────────────────
// Behind Cloudflare (and any reverse proxy) the client IP is in
// x-forwarded-for. Without this, req.ip is the proxy's address and the rate
// limiter collapses every customer into a single bucket.
// TRUST_PROXY accepts a hop count ("1") or "true".
//
// ASE-2026-010: this used to default to 1 hop, which is only correct if a
// proxy really is in front. When the app is reached directly, a hop count
// of 1 means Express trusts the caller's own x-forwarded-for header — so
// the caller chooses the address the rate limiters bucket on, and the
// login limiter (10 attempts per 5 minutes) can be walked straight around
// by sending a new header with every request.
//
// The default is now to trust NOTHING. Behind Cloudflare, set TRUST_PROXY=1
// (or 2 when the origin sits behind a second proxy); with nothing in front,
// leave it unset and the peer address is used. The effective value is
// logged at startup, and production warns when it is left unset, because
// that is the case where every customer shares one rate-limit bucket.
const trustProxyRaw = (process.env.TRUST_PROXY ?? "0").trim().toLowerCase();
const trustProxy =
  trustProxyRaw === "false" || trustProxyRaw === "0" ? false
  : trustProxyRaw === "true" ? true
  : Number.isNaN(Number(trustProxyRaw)) ? false
  : Number(trustProxyRaw);
app.set("trust proxy", trustProxy);

console.log(
  `Trust proxy: ${trustProxy === false ? "disabled (peer address used)" : trustProxy}` +
  (isProduction && !trustProxy
    ? " — WARNING: in production, set TRUST_PROXY=1 when a proxy (Cloudflare) is in " +
      "front of this app, otherwise every client shares one rate-limit bucket."
    : "")
);

// ── 0b. Force HTTPS ───────────────────────────────────────────────────────────
//
// ZAP finding: "HTTPS Content Available via HTTP" (Low). The .htaccess
// already redirects the static site and Cloudflare sets "Always Use HTTPS",
// but the API answered plain HTTP too: an origin that serves the same
// content over both schemes hands a downgrade attacker the cheaper half
// of the connection.
//
// 308 (permanent, method-preserving) rather than 301 so that a POST is
// not silently turned into a GET.
//
// Behind Cloudflare the request arrives over HTTP from the edge with
// `x-forwarded-proto: https`, which is what `req.secure` reports once the
// trust proxy is configured (TRUST_PROXY=1). A request that is already
// secure is left alone.
if (isProduction) {
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (req.secure || req.headers["x-forwarded-proto"] === "https") {
      next();
      return;
    }
    const host = req.headers.host;
    if (!host) {
      next();
      return;
    }
    res.redirect(308, `https://${host}${req.originalUrl}`);
  });
}

// ── 1. Security headers (helmet) — must be first ──────────────────────────────
app.use(helmet({
  strictTransportSecurity: {
    maxAge: 31536000,
    includeSubDomains: true,
    preload: true,
  },
  contentSecurityPolicy: {
    directives: cspConfig,
  },
  // @ts-expect-error — permissionsPolicy works at runtime but @types/helmet doesn't include it
  permissionsPolicy: {
    features: {
      geolocation: [],
      camera: [],
      microphone: [],
      payment: [],
      usb: [],
    },
  },
}));

// ── 1a. Transport headers that do not depend on the request ────────────────
//
// ZAP findings: "Strict-Transport-Security Header Not Set" and
// "X-Content-Type-Options Header Missing" (both Low, both on dynamic API
// responses).
//
// Helmet only sets HSTS when the request is secure — behind Cloudflare
// the edge forwards over HTTP, so the header was missing on responses
// that were in fact served over HTTPS. Setting it here makes it
// unconditional in production, which is what the browser needs to pin
// the origin.
//
// `nosniff` is Helmet's default, but a route that writes its own
// Content-Type (the upload handlers do) can end up with a body the
// browser sniffs as something else. Setting it again on every response
// makes that impossible.
//
// In development these are deliberately NOT set: HSTS on localhost pins
// the browser to HTTPS for a year, and Chrome then refuses to talk to
// the dev server at all.
if (isProduction) {
  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains; preload");
    res.setHeader("X-Content-Type-Options", "nosniff");
    next();
  });
}

// ── 1b. Gzip / Brotli compression ────────────────────────────────────────────
app.use(compression());

// ── 2. Static files ───────────────────────────────────────────────────────────
// Image optimizer must be BEFORE express.static so it intercepts /image/* first
app.use("/image", imageRoutes);

import { existsSync } from "fs";
const FRONTEND_DIST_FALLBACK  = path.resolve(process.cwd(), "../frontend/dist");
const FRONTEND_PUBLIC_FALLBACK = path.resolve(process.cwd(), "../frontend/public");
const frontendDistCandidates = [
  path.join(process.cwd(), "frontend", "dist"),
  FRONTEND_DIST_FALLBACK,
];
const frontendPublicCandidates = [
  path.join(process.cwd(), "frontend", "public"),
  FRONTEND_PUBLIC_FALLBACK,
];
const FRONTEND_DIST_DIR   = frontendDistCandidates.find((d) => existsSync(d))   ?? FRONTEND_DIST_FALLBACK;
const FRONTEND_PUBLIC_DIR = frontendPublicCandidates.find((d) => existsSync(d)) ?? FRONTEND_PUBLIC_FALLBACK;

// Intercept legacy receipt paths before express.static to enforce authentication
app.get("/uploads/:filename", (req: Request, res: Response, next: NextFunction) => {
  const filename = Array.isArray(req.params.filename) ? req.params.filename[0] : req.params.filename;
  if (filename && filename.startsWith("receipt-")) {
    return cookieParser()(req, res, () => {
      authenticate(req, res, () => handleReceiptDownload(req, res));
    });
  }
  next();
});

app.use(express.static(path.join(process.cwd(), "public")));
if (existsSync(FRONTEND_PUBLIC_DIR)) {
  app.use(express.static(FRONTEND_PUBLIC_DIR));
}
if (existsSync(FRONTEND_DIST_DIR)) {
  app.use(express.static(FRONTEND_DIST_DIR));
}

// ── 3. CORS ───────────────────────────────────────────────────────────────────
// credentials:true is required for HttpOnly cookies to work cross-origin.
// NOTE: When credentials:true, origin cannot be "*" — must be explicit.
// In development, allow http://localhost:5173. In production, restrict to ALLOWED_ORIGINS.
import { allowedOrigins, isAllowedOrigin, isProduction } from "./lib/origins.js";

if (isProduction && !process.env.ALLOWED_ORIGINS && process.env.FRONTEND_URL) {
  logger.warn("ALLOWED_ORIGINS is unset, falling back to FRONTEND_URL");
}

logger.info("CORS allowed origins resolved to:", { allowedOrigins });

app.use(cors({
  origin: (origin, callback) => {
    if (!origin || isAllowedOrigin(origin)) {
      callback(null, true);
    } else {
      callback(null, false);
    }
  },
  methods:        ["GET", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization", "x-2fa-token", "x-request-id", "x-telegram-init-data", "Idempotency-Key"],
  exposedHeaders: ["x-request-id"],
  credentials:    true,
}));

// ── 2b. Strip Unix epochs from JSON responses ────────────────────────────────
//
// ZAP finding: "Timestamp Disclosure – Unix" (Low). See
// backend/src/lib/redact.ts for what is stripped and what is not.
app.use(redactResponse());

// ── 3b. Strict Origin Checking (CSRF Defense-in-Depth) ──────────────────────

const TEST_ORIGIN_FALLBACK = "http://localhost:5173";
const IS_TEST_ENV = process.env.NODE_ENV === "test";

app.use((req: Request, res: Response, next: NextFunction) => {
  // Safe methods don't mutate state
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) {
    next();
    return;
  }
  
  // Skip external webhooks and requests authenticated via Telegram initData
  if (
    req.path.includes("/payment/callback") ||
    req.path.includes("/telegram/webhook") ||
    Boolean(req.headers["x-telegram-init-data"])
  ) {
    next();
    return;
  }

  let refererOrigin: string | undefined;
  if (req.headers.referer) {
    try {
      refererOrigin = new URL(req.headers.referer).origin;
    } catch {
      refererOrigin = req.headers.referer;
    }
  }

  const origin =
    req.headers.origin ||
    refererOrigin ||
    (IS_TEST_ENV ? TEST_ORIGIN_FALLBACK : undefined);
  
  if (!origin) {
    res.status(403).json({ success: false, error: "CSRF protection: Missing Origin or Referer header" });
    return;
  }

  const host = req.get("host");
  const isSameHost = Boolean(host && (origin === `http://${host}` || origin === `https://${host}`));
  const isAllowed = isSameHost || isAllowedOrigin(origin);
  if (!isAllowed) {
    res.status(403).json({ success: false, error: "CSRF protection: Origin mismatch" });
    return;
  }
  
  next();
});

// ── 4. Cookie parser (needed for HttpOnly cookie auth) ────────────────────────
app.use(cookieParser());

// ── 5. Request ID correlation — before all routes so req.requestId is always set
app.use(requestId);

// ── 6. Access log — structured JSON with request ID ──────────────────────────
app.use((req: Request, _res: Response, next: NextFunction) => {
  logger.info(`${req.method} ${req.path}`, {
    requestId: req.requestId,
    ip:        req.ip,
  });
  next();
});

// ── 7. Raw body for webhook/payment routes (must come BEFORE JSON parser) ────
app.use((req: Request, _res: Response, next: NextFunction) => {
  if (
    req.path.includes("/payment/callback") ||
    req.path.includes("/telegram/webhook")
  ) {
    express.raw({ type: "*/*", limit: "1mb" })(req, _res, next);
  } else {
    next();
  }
});

// ── 8. JSON parser ────────────────────────────────────────────────────────────
app.use(express.json({ limit: "1mb", strict: true }));

// ── 9. General rate limiter ───────────────────────────────────────────────────
app.use("/api", generalRateLimit);

// ── 9b. Idempotency-Key middleware (POST endpoints only) ────────────────────
//
// Clients that send `Idempotency-Key: <uuid>` on a POST get safe
// retry semantics: the first request runs the handler, subsequent
// requests with the same key return the cached response. Used by
// order creation to handle flaky-mobile-network retries.
app.use("/api", idempotencyMiddleware);

// ── 10. Health check ──────────────────────────────────────────────────────────
//
// Shared function used by both /api/v1/health (preferred) and
// /api/health (backward-compat shim). The two endpoints return the
// same data; v1 includes an `api: "v1"` discriminator.
async function healthCheck() {
  const pool = (await import("./config/db.js")).default;
  let db       = false;
  let telegram = false;

  try {
    const connection = await pool.getConnection();
    await connection.query("SELECT 1");
    connection.release();
    db = true;
  } catch { /* silent */ }

  try {
    const token = process.env.TELEGRAM_BOT_TOKEN;
    if (token) {
      const result = await Promise.race<{ ok: boolean }>([
        globalThis.fetch(`https://api.telegram.org/bot${token}/getMe`)
          .then(r => ({ ok: r.ok })),
        new Promise<{ ok: boolean }>((_resolve, reject) =>
          setTimeout(() => reject(new Error("timeout")), 3_000)
        ),
      ]);
      telegram = result.ok;
    }
  } catch { /* silent */ }

  return {
    db,
    telegram,
    healthy: db && telegram,
  };
}

app.get("/api/v1/health", async (_req, res) => {
  const h = await healthCheck();
  res.status(h.healthy ? 200 : 503).json({
    api:       "v1",
    db:        h.db,
    telegram:  h.telegram,
    timestamp: new Date().toISOString(),
  });
});

// Backward-compat health check (no api version field)
app.get("/api/health", async (_req, res) => {
  const h = await healthCheck();
  res.status(h.healthy ? 200 : 503).json({
    db:        h.db,
    telegram:  h.telegram,
    timestamp: new Date().toISOString(),
  });
});

// ── 11. Routes ────────────────────────────────────────────────────────────────
//
// All routes are mounted at BOTH /api/v1/* and /api/* for backward
// compatibility. New clients should use /api/v1. The /api/* paths will
// be removed in v2.
//
// We use express.Router() sub-routers so the routes themselves don't
// have to know their prefix; each router file can do `router.get("/")`
// etc. and we mount it at multiple paths.
const routeMounts: Array<[string, express.Router]> = [
  ["/auth",         authRoutes],
  ["/staff",        staffRoutes],
  ["/orders",       orderRoutes],
  ["/products",     productRoutes],
  ["/referrals",    referralRoutes],
  // Affiliate self-service portal. Mounted separately from /referrals because
  // its auth model is inverted: role 'affiliate' only, scoped by JWT subject.
  ["/affiliate",    affiliatePortalRoutes],
  ["/telegram",     telegramRoutes],
  ["/stock",        stockRoutes],
  ["/upload",       uploadRoutes],
  ["/vendor-orders",vendorOrderRoutes],
  ["/notifications",notificationRoutes],
  ["/appointments", appointmentRoutes],
  ["/admin",        adminRoutes],
  ["/expenses",     expenseRoutes],
  ["/videos",       videoRoutes],
  ["/media",        mediaRoutes],
  ["/receipts",     receiptsRouter],
  ["/reports",      reportRoutes],
  ["/store-report", storeReportRoutes],
  ["/customers",    customerRoutes],
  ["/sms",          smsRoutes],
  ["/callcenter",   callcenterRoutes],
  ["/performance",  performanceRoutes],
  ["/messages",     messagesRoutes],
  ["/promotions",   promotionRoutes],
];

// ── Public affiliate click tracking ────────────────────────────────────────
// Registered BEFORE the route loop so it is not swallowed by the affiliate
// session guard on the /affiliate router below: a visitor arriving from
// ?ref=CODE has no session yet. Only POST /track-click lives here.
app.use("/api/affiliate",    publicAffiliateRouter);
app.use("/api/v1/affiliate", publicAffiliateRouter);

for (const [path, router] of routeMounts) {
  // Versioned — preferred path
  app.use(`/api/v1${path}`, router);
  // Backward-compat shim — will be removed in v2
  app.use(`/api${path}`, router);
}

// ── 11b. Frontend SPA & Telegram Mini App Fallback ──────────────────────────
app.get(["/tma", "/telegram-store"], (_req: Request, res: Response, next: NextFunction) => {
  const tmaFile = path.join(FRONTEND_DIST_DIR, "tma.html");
  if (existsSync(tmaFile)) {
    res.sendFile(tmaFile);
    return;
  }
  next();
});

app.get(/.*/, (req: Request, res: Response, next: NextFunction) => {
  if (req.path.startsWith("/api") || req.path.startsWith("/image")) {
    next();
    return;
  }

  // Only the application's own pages get the shell (ASE-2026-028).
  //
  // A path that is not a route of the app used to be answered with the
  // shell and a 200, so a scanner could not tell a missing route from a
  // page and a crawler indexed the fallback. Everything that is not a
  // route falls through to the 404 handler instead.
  if (!isApplicationRoute(req.path)) {
    next();
    return;
  }

  const indexFile = path.join(FRONTEND_DIST_DIR, "index.html");
  if (existsSync(indexFile)) {
    res.sendFile(indexFile);
    return;
  }
  next();
});

// ── 12. 404 ───────────────────────────────────────────────────────────────────
app.use((_req: Request, res: Response) => {
  res.status(404).json({ success: false, error: "Not found" });
});

// ── 13. Global error handler ──────────────────────────────────────────────────
app.use((err: Error, req: Request, res: Response, _next: NextFunction) => {
  const log = createLogger(req);

  // A body that is too large or malformed is refused by the parser before
  // it reaches a route handler. That is a client mistake, not a server
  // fault, so it is answered with 413 or 400 — not the 500 the default
  // handler would give it.
  if (isBodyParseError(err)) {
    const { status, message } = describeBodyParseError(err);
    log.warn(`Rejected body on ${req.method} ${req.path}: ${message}`);
    if (!res.headersSent) {
      res.status(status).json({ success: false, error: message });
    }
    return;
  }

  log.error(`Unhandled error on ${req.method} ${req.path}`, err);
  if (!res.headersSent) {
    // safeJson strips a numeric epoch from the error body and survives a
    // circular payload, so the error handler cannot itself throw while
    // handling an error.
    res.status(500).json(safeJson({
      success: false,
      error: process.env.NODE_ENV === "production" ? "Internal server error" : err.message,
    }));
  }
});

export default app;
