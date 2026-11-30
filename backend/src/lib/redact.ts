/**
 * lib/redact.ts
 * Asella Organic — response redaction.
 *
 * ZAP finding: "Timestamp Disclosure – Unix" (Low). The API echoed Unix
 * epoch numbers into JSON bodies — the `exp` of a reset token, the
 * `iat`/`exp` of a session claim. A ten-digit number in a JSON body is a
 * timestamp, and a timestamp leaks two things: roughly when the server
 * built the response, and when the subject's credential expires.
 *
 * The rule is deliberately narrow, because a redaction that is too eager
 * breaks the clients that read the response:
 *
 *   • Only values that actually look like an epoch are touched — an
 *     integer between 1e9 (September 2001) and 1e13 (the year 2286 in
 *     milliseconds). A price, a count or a quantity is never in that
 *     range, and a Unix timestamp in seconds is in it while a millisecond
 *     timestamp is in the wider band.
 *   • Only the known timestamp keys are touched. The API returns its
 *     dates as ISO strings (`2026-11-29T13:28:50.000Z`) because MySQL
 *     DATETIME columns come back as Date objects; those are left alone.
 *     The frontend renders them, and an ISO date discloses nothing the
 *     client did not already have.
 *
 * See ZAP_MITIGATION_PLAN.md §9.
 */

/** Keys whose numeric value is a Unix epoch. */
const EPOCH_KEY_PATTERN =
  /^(iat|exp|nbf|createdAt|updatedAt|created_at|updated_at|_created|_updated|timestamp)$/i;

/** 2001-09-09T01:46:40Z — the lower bound of "looks like a timestamp". */
export const EPOCH_MIN = 1_000_000_000;

/** The year 2286 in milliseconds — the upper bound. */
export const EPOCH_MAX = 10_000_000_000_000;

/**
 * True when the value is an integer that looks like a Unix epoch.
 *
 * The band spans both seconds (1e9 … 1e10) and milliseconds
 * (1e12 … 1e13), so a caller does not have to know which unit the
 * producer used.
 */
export function isUnixEpoch(value: unknown): boolean {
  if (typeof value !== "number") return false;
  if (!Number.isFinite(value) || !Number.isInteger(value)) return false;
  return value >= EPOCH_MIN && value <= EPOCH_MAX;
}

/**
 * Replace every numeric epoch under a timestamp key with `null`.
 *
 * `null` rather than `undefined`: `undefined` disappears from the JSON
 * entirely, which changes the *shape* of the response. A client that
 * reads `payload.exp` gets `null` and fails the same way it would fail
 * on a missing key — but the shape of the document stays stable, and a
 * scanner cannot tell a stripped field from a field that was never
 * there.
 */
export function redactUnixTimestamps<T>(payload: T): T {
  if (payload === null || typeof payload !== "object") return payload;

  if (Array.isArray(payload)) {
    return payload.map((entry) => redactUnixTimestamps(entry)) as unknown as T;
  }

  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload as Record<string, unknown>)) {
    if (EPOCH_KEY_PATTERN.test(key) && isUnixEpoch(value)) {
      out[key] = null;
      continue;
    }
    out[key] = redactUnixTimestamps(value);
  }
  return out as T;
}

/**
 * Redact timestamps and survive a circular structure.
 *
 * A circular payload is not a malformed response — it is a bug in the
 * route that built it — but `JSON.stringify` throws on one, and an
 * error handler that throws while handling an error turns a 500 into a
 * hung request. The cycle is replaced with the string "[Circular]".
 */
export function safeJson<T>(payload: T): T {
  const seen = new WeakSet<object>();

  const scrub = (value: unknown): unknown => {
    if (value === null || typeof value !== "object") return value;

    if (seen.has(value)) return "[Circular]";
    seen.add(value);

    if (Array.isArray(value)) {
      return value.map(scrub);
    }

    if (value instanceof Date) return value;

    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (EPOCH_KEY_PATTERN.test(key) && isUnixEpoch(entry)) {
        out[key] = null;
        continue;
      }
      out[key] = scrub(entry);
    }
    return out;
  };

  return scrub(payload) as T;
}
