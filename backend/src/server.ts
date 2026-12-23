/**
 * src/server.ts
 * Asella Organic — HTTP Server Entry Point (MySQL)
 */

import "./config/env.js";
import app from "./app.js";
import cron from "node-cron";
import { sendMorningBriefing, initBotConfiguration } from "./lib/telegram.js";
import { sendWeeklyAffiliateReports } from "./scripts/affiliate-report-cron.js";
import { startSmsDispatcher, stopSmsDispatcher } from "./lib/smsQueue.js";
import { syncPromotionSchedules } from "./lib/promotions.js";
import { reencryptPlaintextTwoFaSecrets } from "./lib/twoFaSecrets.js";
import { warnOnMissingOrderColumns } from "./config/db.js";

const PORT = Number(process.env.PORT ?? 3000);

const server = app.listen(PORT, "0.0.0.0", () => {
  console.log(`\n Asella Organic Full-Stack Server running`);
  console.log(`   http://0.0.0.0:${PORT}`);
  console.log(`   http://0.0.0.0:${PORT}/api/health\n`);

  // A database migrated before this code was deployed answers 500 on every
  // order page. Say which migration is missing instead of leaving the
  // dashboard blank.
  void warnOnMissingOrderColumns();

  // Asynchronously synchronize bot commands, descriptions, and menu button
  void initBotConfiguration();

  // The two-factor seeds written before ASE-2026-020 are still in the
  // clear. Rewrite them once, in the background: nobody is waiting on
  // it, and a failure leaves the old (readable) rows in place.
  void reencryptPlaintextTwoFaSecrets()
    .then((result) => {
      if (result.skipped) {
        console.warn(
          "[2fa] TWO_FA_ENCRYPTION_KEY is not set - the two-factor seeds are\n" +
          "      stored in the clear. See security/findings/REGISTER.md ASE-2026-020.",
        );
      } else if (result.reencrypted > 0) {
        console.log(`[2fa] re-encrypted ${result.reencrypted} two-factor secret(s)`);
      }
    })
    .catch((err) => {
      console.error("[2fa] could not re-encrypt the two-factor secrets:", err?.message ?? err);
    });
});

// ── Graceful shutdown on SIGINT/SIGTERM/uncaughtException/unhandledRejection 

async function shutdown(signal: string): Promise<void> {
  console.log(`\n[server] ${signal} received — shutting down gracefully...`);
  // Stop accepting new SMS work before closing the pool, so an in-flight
  // tick cannot try to write to a closed connection.
  stopSmsDispatcher();
  server.close(async () => {
    const pool = (await import("./config/db.js")).default;
    await pool.end(); // Compatible with mysql2/promise
    console.log("[server] DB pool closed. Goodbye.");
    process.exit(0);
  });

  setTimeout(() => {
    console.error("[server] Force exit after timeout.");
    process.exit(1);
  }, 10_000);
}

// ── Schedule morning briefing (daily at 8:00 AM EAT) ────────────
// The early run reports yesterday, which by 08:00 is already over in Addis
// time. Later runs re-report the same day so anything entered after 08:00 is
// not lost; each run has its own idempotency key, so nothing is sent twice.
cron.schedule("0 8 * * *", () => void sendMorningBriefing({ slot: "early" }), {
  timezone: "Africa/Addis_Ababa",
});
cron.schedule("0 13 * * *", () => void sendMorningBriefing({ slot: "afternoon" }), {
  timezone: "Africa/Addis_Ababa",
});
cron.schedule("30 19 * * *", () => void sendMorningBriefing({ slot: "evening" }), {
  timezone: "Africa/Addis_Ababa",
});

// ── Weekly affiliate sales & engagement summary (Mondays, 8:00 AM EAT) ──
cron.schedule("0 8 * * 1", () => {
  void sendWeeklyAffiliateReports();
}, {
  timezone: "Africa/Addis_Ababa",
});

// ── Promotion lifecycle sync (every minute, EAT) ─────────────────────────
cron.schedule("* * * * *", () => {
  void syncPromotionSchedules();
}, {
  timezone: "Africa/Addis_Ababa",
});

// ── SMS dispatcher ─────────────────────────────────────────────────────
// No-ops unless the ACTIVE transport is configured, so a machine without
// outbound SMS credentials starts normally with SMS simply inert.
startSmsDispatcher();

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT",  () => shutdown("SIGINT"));
process.on("uncaughtException", (err) => {
  console.error("[server] Uncaught exception:", err);
  shutdown("uncaughtException");
});
process.on("unhandledRejection", (reason) => {
  console.error("[server] Unhandled rejection:", reason);
});