/**
 * src/lib/twoFaSecrets.ts
 * Asella Organic — Re-encrypt the two-factor seeds written before ASE-2026-020
 *
 * The seeds of the accounts that enrolled before the encryption existed
 * are still in the clear. This module rewrites them in the encrypted
 * format, and the server runs it once at boot.
 *
 * It is deliberately boring:
 *
 *   • it only touches rows whose seed does not already carry the
 *     `enc:v1:` marker, so running it twice is harmless;
 *   • it skips the whole job when no encryption key is configured, so a
 *     deployment that has not chosen a key yet keeps working (the read
 *     path still understands a bare seed);
 *   • it never prints a seed, in any form.
 *
 * The job is not part of a request: it runs at boot, once, and the
 * number of enrolled accounts is a handful.
 */

import pool from "../config/db.js";
import { encryptSecret, isEncryptedSecret, twoFaKeyConfigured } from "./secretBox.js";

export interface ReencryptionResult {
  /** Rows that were rewritten. */
  reencrypted: number;
  /** True when no key was configured and nothing was touched. */
  skipped: boolean;
}

/**
 * Rewrite every plaintext two-factor seed in the encrypted format.
 *
 * Returns how many rows changed. A failure is the caller's business -
 * this function lets the error out rather than pretending it worked.
 */
export async function reencryptPlaintextTwoFaSecrets(): Promise<ReencryptionResult> {
  if (!twoFaKeyConfigured()) {
    return { reencrypted: 0, skipped: true };
  }

  const [rows] = await pool.query(
    `SELECT id, two_factor_secret FROM staff_users
      WHERE two_factor_secret IS NOT NULL
        AND two_factor_secret <> ''`,
  ) as [any[], any];

  let reencrypted = 0;

  for (const row of rows) {
    const stored = String(row.two_factor_secret);

    // Already encrypted - nothing to do.
    if (isEncryptedSecret(stored)) continue;

    // A seed that is already short is not a seed we can encrypt into
    // something that still verifies: leave it to the operator.
    if (!stored) continue;

    await pool.query(
      `UPDATE staff_users SET two_factor_secret = ?, updated_at = NOW() WHERE id = ?`,
      [encryptSecret(stored), row.id],
    );

    reencrypted += 1;
  }

  return { reencrypted, skipped: false };
}
