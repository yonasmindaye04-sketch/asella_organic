/**
 * src/lib/totp.ts
 * Asella Organic — TOTP verification
 *
 * One place that decides how a one-time code is checked, so the routes
 * that ask for the second factor and the route that switches it on agree
 * with each other.
 */

import { verifySync } from "otplib";

/** Length of a TOTP step, in seconds. */
const TOTP_STEP_SECONDS = 30;

/**
 * How many steps on either side of the current one are accepted.
 *
 * A code belongs to a step. The phone that produces the code and the
 * server that checks it keep their own clocks, and a code minted two
 * seconds before a step boundary is checked a second later - already in
 * the next step. With a tolerance of zero the server refuses it, and the
 * person on the other end is told their code is wrong. RFC 6238
 * (section 5.2) says a verifier should accept the neighbouring step for
 * exactly this reason: the code is still the code, it is the clocks that
 * disagree.
 *
 * One step either way is a 90 second window for a six digit code.
 * Guessing it is not practical, and the reason is the rate limiter, not
 * the window: /api answers a caller 600 requests a minute, so the code is
 * gone long before it could be guessed. The rate limit is what protects
 * the second factor; the window only keeps the clock from doing it.
 */
export const TOTP_STEP_TOLERANCE = 1;

/**
 * Check a one-time code against a secret.
 *
 * The code is checked against the current step and the neighbouring ones.
 * otplib's own `epochTolerance` option does not widen the window of a
 * TOTP check, so the neighbouring steps are checked explicitly.
 *
 * A malformed code - letters, the wrong number of digits - is not a valid
 * code. It is answered as "not valid" rather than as an error, so a
 * caller cannot turn the second factor into a server error.
 */
export function verifyTotp(token: string, secret: string): boolean {
  const now = Math.floor(Date.now() / 1000);

  for (let step = -TOTP_STEP_TOLERANCE; step <= TOTP_STEP_TOLERANCE; step += 1) {
    try {
      const result = verifySync({
        token,
        secret,
        epoch: now + step * TOTP_STEP_SECONDS,
      });
      if (result.valid) return true;
    } catch {
      // otplib throws for a token that is not six digits, and for a
      // secret that is too short. Neither is a valid code.
      return false;
    }
  }

  return false;
}
