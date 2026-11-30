/**
 * middleware/redactResponse.ts
 * Asella Organic — strip Unix epochs from JSON responses.
 *
 * ZAP finding: "Timestamp Disclosure – Unix" (Low).
 *
 * The middleware wraps `res.json` so that every JSON body leaves the
 * process without the numeric epochs the routes put in it. It is applied
 * globally rather than route by route, because the disclosure is a
 * property of the *shape* of the response, not of one handler — a
 * handler added next year would otherwise reintroduce it silently.
 *
 * What it does NOT touch:
 *   • `res.send` with a string — a body that is not JSON has no keys to
 *     redact, and rewriting it would risk corrupting it.
 *   • ISO date strings — the API returns dates that way and the frontend
 *     renders them. See backend/src/lib/redact.ts for the reasoning.
 *   • Numbers that do not look like an epoch — prices, counts, quantities.
 *
 * See ZAP_MITIGATION_PLAN.md §9.
 */

import type { RequestHandler } from "express";
import { safeJson } from "../lib/redact.js";

export function redactResponse(): RequestHandler {
  return (_req, res, next) => {
    const originalJson = res.json.bind(res);

    res.json = ((body: unknown) => {
      // If the redaction itself ever throws, fall back to the original
      // body rather than failing the request: a slightly leaky response
      // beats a 500.
      try {
        return originalJson(safeJson(body));
      } catch {
        return originalJson(body);
      }
    }) as typeof res.json;

    next();
  };
}

export default redactResponse;
