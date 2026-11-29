/**
 * backend/tests/unit/totp.test.ts
 * Asella Organic — TOTP Verification Tests
 */

import { describe, it, expect } from "@jest/globals";
import { generateSecret, generateSync } from "otplib";
import { TOTP_STEP_TOLERANCE, verifyTotp } from "../../src/lib/totp.js";

const STEP_SECONDS = 30;

function secret(): string {
  // Generated rather than hardcoded: a secret that works here is a secret
  // the real 2FA path would accept (otplib wants at least 16 bytes).
  return generateSecret();
}

function codeFor(secretValue: string, epochSeconds: number): string {
  return generateSync({ secret: secretValue, epoch: epochSeconds });
}

describe("verifyTotp", () => {
  it("accepts the code of the current step", () => {
    const s = secret();
    expect(verifyTotp(codeFor(s, Math.floor(Date.now() / 1000)), s)).toBe(true);
  });

  it("accepts the code of the neighbouring step", () => {
    // The clock of the phone and the clock of the server disagree by a
    // second or two all the time. A code minted just before a step
    // boundary reaches the server just after it, and the server must not
    // call that a wrong code.
    const s = secret();
    const now = Math.floor(Date.now() / 1000);

    expect(verifyTotp(codeFor(s, now - STEP_SECONDS), s)).toBe(true);
    expect(verifyTotp(codeFor(s, now + STEP_SECONDS), s)).toBe(true);
  });

  it("refuses a code from a step beyond the tolerance", () => {
    const s = secret();
    const now = Math.floor(Date.now() / 1000);
    const tooOld = now - STEP_SECONDS * (TOTP_STEP_TOLERANCE + 1);
    const tooNew = now + STEP_SECONDS * (TOTP_STEP_TOLERANCE + 1);

    expect(verifyTotp(codeFor(s, tooOld), s)).toBe(false);
    expect(verifyTotp(codeFor(s, tooNew), s)).toBe(false);
  });

  it("refuses a code that belongs to another secret", () => {
    const s = secret();
    const other = secret();
    const now = Math.floor(Date.now() / 1000);

    expect(verifyTotp(codeFor(other, now), s)).toBe(false);
  });

  it("refuses a malformed code instead of throwing", () => {
    const s = secret();

    // A code that is not six digits is not a valid code. It must not turn
    // the second factor into a server error.
    expect(verifyTotp("abcdef", s)).toBe(false);
    expect(verifyTotp("", s)).toBe(false);
    expect(verifyTotp("1234567", s)).toBe(false);
  });
});
