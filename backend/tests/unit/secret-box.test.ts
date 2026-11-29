/**
 * backend/tests/unit/secret-box.test.ts
 * Asella Organic — The two-factor seeds are encrypted at rest (ASE-2026-020)
 *
 * The TOTP seed of every enrolled account was written to the database in
 * the clear. The seed IS the second factor: whoever reads it can generate
 * the codes. These tests pin down the properties of the replacement —
 * that it round-trips, that it does not leak, that it authenticates, and
 * that the seeds written before the change keep working.
 */

import { describe, it, expect } from "@jest/globals";
import {
  encryptSecret,
  decryptSecret,
  isEncryptedSecret,
  resolveTwoFaKey,
  twoFaKeyConfigured,
  TwoFaKeyConfigError,
  SECRET_PREFIX,
} from "../../src/lib/secretBox.js";

/** A 32-byte key, as the environment would carry it. */
const KEY = {
  TWO_FA_ENCRYPTION_KEY: Buffer.from("a-test-key-for-the-secret-box-xx").toString("base64"),
};

const OTHER_KEY = {
  TWO_FA_ENCRYPTION_KEY: Buffer.from("another-key-for-the-suite-yyyyyy").toString("base64"),
};

describe("the encryption key", () => {
  it("accepts 64 hex characters", () => {
    const hex = "ab".repeat(32);
    expect(resolveTwoFaKey({ TWO_FA_ENCRYPTION_KEY: hex }).length).toBe(32);
  });

  it("accepts base64", () => {
    expect(resolveTwoFaKey(KEY).length).toBe(32);
  });

  it("accepts base64url", () => {
    const bytes = Buffer.from("a-test-key-for-the-secret-box-xx");
    const urlSafe = bytes.toString("base64url");
    expect(resolveTwoFaKey({ TWO_FA_ENCRYPTION_KEY: urlSafe })).toEqual(bytes);
  });

  it("refuses a missing key", () => {
    expect(() => resolveTwoFaKey({})).toThrow(TwoFaKeyConfigError);
    expect(() => resolveTwoFaKey({ TWO_FA_ENCRYPTION_KEY: "   " })).toThrow(TwoFaKeyConfigError);
  });

  it("refuses a key of the wrong size", () => {
    expect(() => resolveTwoFaKey({ TWO_FA_ENCRYPTION_KEY: "too short" })).toThrow(TwoFaKeyConfigError);
    expect(() => resolveTwoFaKey({ TWO_FA_ENCRYPTION_KEY: "ab".repeat(16) })).toThrow(TwoFaKeyConfigError);
  });

  it("reports whether a key is usable", () => {
    expect(twoFaKeyConfigured(KEY)).toBe(true);
    expect(twoFaKeyConfigured({})).toBe(false);
  });
});

describe("a stored two-factor seed", () => {
  it("round-trips", () => {
    const secret = "JBSWY3DPEHPK3PXP";
    const stored = encryptSecret(secret, KEY);

    expect(stored.startsWith(SECRET_PREFIX)).toBe(true);
    expect(stored).not.toContain(secret);
    expect(decryptSecret(stored, KEY)).toBe(secret);
  });

  it("never produces the same ciphertext twice", () => {
    const secret = "JBSWY3DPEHPK3PXP";
    expect(encryptSecret(secret, KEY)).not.toBe(encryptSecret(secret, KEY));
  });

  it("does not decrypt under a different key", () => {
    const stored = encryptSecret("JBSWY3DPEHPK3PXP", KEY);
    expect(() => decryptSecret(stored, OTHER_KEY)).toThrow(TwoFaKeyConfigError);
  });

  it("does not decrypt once the ciphertext is edited", () => {
    const stored = encryptSecret("JBSWY3DPEHPK3PXP", KEY);
    const parts  = stored.slice(SECRET_PREFIX.length).split(".");
    // Flip a character of the ciphertext itself.
    const data   = parts[2];
    const flipped = (data[0] === "A" ? "B" : "A") + data.slice(1);
    const tampered = SECRET_PREFIX + [parts[0], parts[1], flipped].join(".");

    expect(() => decryptSecret(tampered, KEY)).toThrow(TwoFaKeyConfigError);
  });

  it("does not decrypt when the tag is edited", () => {
    const stored = encryptSecret("JBSWY3DPEHPK3PXP", KEY);
    const parts  = stored.slice(SECRET_PREFIX.length).split(".");
    const tag    = parts[1];
    const flipped = (tag[0] === "A" ? "B" : "A") + tag.slice(1);

    expect(() => decryptSecret(SECRET_PREFIX + [parts[0], flipped, parts[2]].join("."), KEY))
      .toThrow(TwoFaKeyConfigError);
  });

  it("rejects a malformed ciphertext", () => {
    expect(() => decryptSecret(SECRET_PREFIX + "not.base64parts", KEY)).toThrow(TwoFaKeyConfigError);
  });

  it("still reads a seed that was written before the encryption existed", () => {
    // The rows that were already in the database. They have to keep
    // working while the re-encryption catches up.
    const legacy = "JBSWY3DPEHPK3PXP";
    expect(isEncryptedSecret(legacy)).toBe(false);
    expect(decryptSecret(legacy, KEY)).toBe(legacy);
    expect(decryptSecret(legacy, {})).toBe(legacy); // no key needed for the old format
  });

  it("recognises its own ciphertext", () => {
    expect(isEncryptedSecret(encryptSecret("JBSWY3DPEHPK3PXP", KEY))).toBe(true);
    expect(isEncryptedSecret(null)).toBe(false);
    expect(isEncryptedSecret(undefined)).toBe(false);
    expect(isEncryptedSecret("")).toBe(false);
  });
});
