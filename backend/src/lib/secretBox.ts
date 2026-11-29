/**
 * src/lib/secretBox.ts
 * Asella Organic — Encryption at rest for the two-factor secrets (ASE-2026-020)
 *
 * The TOTP shared secret of every enrolled account was written to
 * `staff_users.two_factor_secret` in the clear. A database dump, a
 * backup, or a read-only SQL mistake turned every enrolled staff
 * account into a two-factor one: the seed is the second factor, and
 * anyone holding it can generate the codes.
 *
 * This module encrypts that seed with AES-256-GCM under a key that
 * lives in the environment, not in the database:
 *
 *   • `TWO_FA_ENCRYPTION_KEY` — 32 bytes, given as 64 hex characters
 *     or as base64. There is no default and no fallback: a key that is
 *     hard-coded here would be exactly as readable as the secrets it
 *     protects.
 *   • The ciphertext is stored in the same column, prefixed with
 *     `enc:v1:` so the format can be recognised without guessing.
 *
 * Two properties are deliberate:
 *
 *   1. A value WITHOUT the prefix is returned unchanged. Every seed
 *      written before this change is still readable, so a deployment
 *      that has not run the re-encryption yet keeps working instead of
 *      locking every enrolled account out of the routes that demand a
 *      second factor.
 *   2. GCM is authenticated: a ciphertext that was edited in the
 *      database does not decrypt, it raises. A wrong key raises as
 *      well. Neither can turn into "the code was simply wrong".
 *
 * Losing the key means losing the seeds: every enrolled device has to
 * enrol again. That is the price of not keeping the key next to the
 * data.
 */

import crypto from "crypto";

// ── Constants ──────────────────────────────────────────────────────────────

/** Marks a value as ciphertext. The version is in the marker. */
export const SECRET_PREFIX = "enc:v1:";

const ALGORITHM = "aes-256-gcm";
const KEY_BYTES = 32;
const IV_BYTES  = 12;
const TAG_BYTES = 16;

// ── Errors ─────────────────────────────────────────────────────────────────

/**
 * Thrown when the encryption key cannot be used.
 *
 * Distinct from a generic Error so the caller can answer with a clear
 * "this server cannot do that right now" instead of pretending the
 * code was wrong — and so a missing key never reads as a security
 * check that passed.
 */
export class TwoFaKeyConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TwoFaKeyConfigError";
  }
}

// ── Key resolution ────────────────────────────────────────────────────────

/**
 * Resolve the encryption key from an environment-shaped record.
 *
 * Accepts 64 hex characters or base64 (standard or URL-safe). Nothing
 * else, and no default: a key that is missing or the wrong size throws.
 */
export function resolveTwoFaKey(source: NodeJS.ProcessEnv = process.env): Buffer {
  const raw = source.TWO_FA_ENCRYPTION_KEY;

  if (raw === undefined || raw.trim() === "") {
    throw new TwoFaKeyConfigError(
      "TWO_FA_ENCRYPTION_KEY is not set - the two-factor secrets cannot be encrypted",
    );
  }

  const value = raw.trim();

  let key: Buffer | null = null;

  if (/^[0-9a-fA-F]{64}$/.test(value)) {
    key = Buffer.from(value, "hex");
  } else {
    const decoded = Buffer.from(value, "base64");
    if (decoded.length === KEY_BYTES) key = decoded;
  }

  if (!key || key.length !== KEY_BYTES) {
    throw new TwoFaKeyConfigError(
      "TWO_FA_ENCRYPTION_KEY must be 32 bytes (64 hex characters, or base64 of 32 bytes)",
    );
  }

  return key;
}

/** Whether the key is usable. Used to decide what to warn about at boot. */
export function twoFaKeyConfigured(source: NodeJS.ProcessEnv = process.env): boolean {
  try {
    resolveTwoFaKey(source);
    return true;
  } catch {
    return false;
  }
}

// ── Encrypt / decrypt ─────────────────────────────────────────────────────

/** Whether a stored value is ciphertext rather than a bare secret. */
export function isEncryptedSecret(value: string | null | undefined): boolean {
  return typeof value === "string" && value.startsWith(SECRET_PREFIX);
}

/**
 * Encrypt a secret for storage.
 *
 * A fresh random IV per call, so the same secret never produces the
 * same ciphertext twice and two rows never look alike.
 */
export function encryptSecret(plaintext: string, source: NodeJS.ProcessEnv = process.env): string {
  const key = resolveTwoFaKey(source);

  const iv     = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);

  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag        = cipher.getAuthTag();

  return (
    SECRET_PREFIX +
    [iv, tag, ciphertext].map((part) => part.toString("base64url")).join(".")
  );
}

/**
 * Read a stored secret.
 *
 * A value that is not ciphertext is returned unchanged: that is the
 * seed written before ASE-2026-020, and it still has to work while the
 * re-encryption catches up.
 *
 * A ciphertext that does not authenticate raises — a wrong key, a
 * damaged row, or an edit in the database. It never returns a wrong
 * secret.
 */
export function decryptSecret(stored: string, source: NodeJS.ProcessEnv = process.env): string {
  if (!isEncryptedSecret(stored)) return stored;

  const parts = stored.slice(SECRET_PREFIX.length).split(".");
  if (parts.length !== 3) {
    throw new TwoFaKeyConfigError("stored two-factor secret is malformed");
  }

  const [ivPart, tagPart, dataPart] = parts;

  if (!ivPart || !tagPart || !dataPart) {
    throw new TwoFaKeyConfigError("stored two-factor secret is malformed");
  }

  const iv  = Buffer.from(ivPart, "base64url");
  const tag = Buffer.from(tagPart, "base64url");

  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
    throw new TwoFaKeyConfigError("stored two-factor secret is malformed");
  }

  const key       = resolveTwoFaKey(source);
  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(tag);

  try {
    return Buffer.concat([
      decipher.update(Buffer.from(dataPart, "base64url")),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    throw new TwoFaKeyConfigError(
      "stored two-factor secret could not be decrypted - the encryption key does not match",
    );
  }
}
