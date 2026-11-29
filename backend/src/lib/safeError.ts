/**
 * src/lib/safeError.ts
 *
 * The message a caller is given when something failed.
 *
 * `err.message` is not a safe thing to hand out. A driver error reads
 *
 *     ER_DUP_ENTRY: Duplicate entry 'ORD-20261128-0001' for key 'PRIMARY'
 *     ER_NO_SUCH_TABLE: Table 'asella_organic_db.orders' doesn't exist
 *
 * which tells the caller the schema, the table and the key layout — and
 * in the Mini App it is written straight into a Telegram chat, where
 * anyone who can see the chat reads it.
 *
 * The rule here: a message that was written for the user is shown to the
 * user, everything else becomes a short generic sentence. The real error
 * is logged on the server, where it belongs.
 */
import { logger } from "./logger.js";
import type { Request } from "express";

/**
 * The generic message. Kept short enough to read on a phone and free of
 * anything about the inside of the application.
 */
export const GENERIC_ERROR_MESSAGE =
  "Something went wrong on our side. Please try again.";

/**
 * Errors whose message was written for the user and are safe to show.
 *
 * These are raised deliberately by the application with a message that
 * says what the caller should do differently. Everything else — a driver
 * error, a TypeError, a failed fetch — is not.
 */
const SAFE_ERROR_NAMES = new Set([
  "OrderItemResolutionError",
  "ProductGroupError",
]);

/** Whether this error carries a message that may be shown to a caller. */
export function hasSafeMessage(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return SAFE_ERROR_NAMES.has(err.name);
}

/**
 * The message to send back to the caller.
 *
 * `fallback` is the message for this particular route — "Failed to load
 * profile", "Failed to create order" — so the caller still learns what
 * did not work, without learning anything about the internals.
 */
export function safeErrorMessage(err: unknown, fallback: string): string {
  if (hasSafeMessage(err) && err instanceof Error && err.message) {
    return err.message;
  }
  return fallback || GENERIC_ERROR_MESSAGE;
}

/**
 * Logs the real error and returns the message to send back.
 *
 * The error is logged with the request id, so a report from a customer
 * can be traced to the exact call that failed.
 */
export function logAndSafeMessage(
  req: Request | undefined,
  err: unknown,
  fallback: string,
  context?: string
): string {
  const suffix = context ? ` (${context})` : "";
  const detail = err instanceof Error ? err.stack ?? err.message : String(err);
  const requestId = req?.requestId ?? "no-request-id";
  logger.error(`Unhandled error${suffix} [${requestId}]`, { error: detail });
  return safeErrorMessage(err, fallback);
}

/**
 * Logs the real error and returns a generic message, for the places
 * where the error is written into a chat rather than into a response.
 */
export function logAndGenericMessage(
  req: Request | undefined,
  err: unknown,
  context?: string
): string {
  logAndSafeMessage(req, err, GENERIC_ERROR_MESSAGE, context);
  return GENERIC_ERROR_MESSAGE;
}
