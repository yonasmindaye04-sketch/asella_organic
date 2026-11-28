/**
 * src/middleware/uploadError.ts
 *
 * Turns the errors a multipart upload can produce into a 4xx answer.
 *
 * Without this an oversized or malformed upload falls through to
 * Express's default handler and the client is told "Internal server
 * error" — a 500 for what is a client-side mistake. The request did not
 * reach the handler: the parser refused it.
 *
 * Three things can go wrong on the way in:
 *
 *   * multer's own errors (LIMIT_FILE_SIZE, LIMIT_UNEXPECTED_FILE, ...)
 *   * body-parser's "entity.too.large" for a body over the limit
 *   * a malformed multipart body, which arrives as a SyntaxError
 *
 * All three are answered with 400 or 413 and a message that says which
 * rule was broken. The upload handlers themselves then answer 400 for a
 * file whose *contents* are not acceptable, and 500 for a failure on our
 * side — the two are different things and the difference is what tells a
 * customer whether to retry with a smaller file or to call us.
 */
import { Request, Response, NextFunction } from "express";
import multer from "multer";

/** Maximum size accepted by the caller, for the error message. */
export interface UploadLimitOptions {
  /** The limit in bytes, used to write "File is larger than N MB". */
  maxBytes: number;
  /** The name of the field, used to write "image is larger than ...". */
  field?: string;
}

function humanSize(bytes: number): string {
  const mb = bytes / 1024 / 1024;
  return `${Math.round(mb * 10) / 10} MB`;
}

/**
 * The message for a multer error. The code says which limit was hit, so
 * the client can tell "your file is too big" from "that is not a file we
 * accept".
 */
export function describeMulterError(err: multer.MulterError, opts: UploadLimitOptions): string {
  const subject = opts.field ? `The ${opts.field}` : "The file";

  switch (err.code) {
    case "LIMIT_FILE_SIZE":
      return `${subject} is larger than ${humanSize(opts.maxBytes)}.`;
    case "LIMIT_UNEXPECTED_FILE":
      return `${subject} was not expected on this form.`;
    case "LIMIT_FILE_COUNT":
    case "LIMIT_PART_COUNT":
      return "Too many files were sent in one request.";
    case "LIMIT_FIELD_KEY":
    case "LIMIT_FIELD_VALUE":
    case "LIMIT_FIELD_COUNT":
      return "The form contains a field that is too long or too many fields were sent.";
    default:
      return "The upload could not be read.";
  }
}

/**
 * The status a multer error deserves: 413 for a file that is too big,
 * 400 for everything else.
 */
export function multerErrorStatus(err: multer.MulterError): number {
  return err.code === "LIMIT_FILE_SIZE" ? 413 : 400;
}

/**
 * Wraps a multer middleware so its errors become a clean 4xx.
 *
 *   router.post("/thing", uploadThing, handler)
 *
 * where uploadThing is
 *
 *   const uploadThing = mapUploadErrors(upload.single("thing"), { maxBytes });
 */
export function mapUploadErrors(
  middleware: (req: Request, res: Response, next: NextFunction) => void,
  opts: UploadLimitOptions
) {
  return (req: Request, res: Response, next: NextFunction): void => {
    middleware(req, res, (err: unknown) => {
      if (err instanceof multer.MulterError) {
        res.status(multerErrorStatus(err)).json({
          success: false,
          error: describeMulterError(err, opts),
        });
        return;
      }

      // A body that is not a multipart body at all is refused by the
      // parser with a plain Error ("Unexpected end of form"), not a
      // MulterError. That is a malformed request, not a server fault,
      // so it is answered with 400 here rather than falling through to
      // the global handler as a 500.
      if (err instanceof Error && isMultipartParseError(err)) {
        res.status(400).json({
          success: false,
          error: "The upload could not be read. The request body is not a valid multipart form.",
        });
        return;
      }

      next(err);
    });
  };
}

/**
 * Whether an error came out of the multipart parser rather than out of
 * the application.
 *
 * busboy (which multer uses) reports a malformed body with a plain Error
 * whose message says what it did not like: "Unexpected end of form",
 * "Malformed part header", "Unsupported content type". Those are the
 * parser's own words, so the message is a reliable signal.
 */
export function isMultipartParseError(err: Error): boolean {
  const message = err.message ?? "";
  return (
    message.startsWith("Unsupported content type") ||
    message.startsWith("Unexpected end of form") ||
    message.startsWith("Malformed part header") ||
    message.startsWith("Multipart: Boundary not found") ||
    message.startsWith("Unexpected end of multipart data")
  );
}

/**
 * Whether an error came out of body-parser or the multipart parser
 * rather than out of the application, and what it should be answered
 * with.
 *
 * body-parser marks its errors with a `type` and a 4xx `status`
 * ("entity.too.large" is 413, a malformed body is 400). A multipart
 * parse failure arrives as a plain SyntaxError with no status, and is a
 * 400 as well.
 */
export function isBodyParseError(err: unknown): err is Error & { status?: number; type?: string } {
  if (!(err instanceof Error)) return false;
  const candidate = err as Error & { status?: number; type?: string };
  // body-parser tags its own errors with `type`. Nothing else in the
  // application sets it, so this cannot catch an application's error by
  // accident.
  return (
    candidate.type === "entity.too.large" ||
    candidate.type === "entity.parse.failed" ||
    candidate.type === "encoding.unsupported" ||
    candidate.type === "charset.unsupported" ||
    candidate.type === "request.aborted"
  );
}

/** The status and message for a body-parser error. */
export function describeBodyParseError(err: unknown): { status: number; message: string } {
  const candidate = err as Error & { status?: number; type?: string };

  if (candidate?.type === "entity.too.large") {
    return { status: 413, message: "The request body is larger than this endpoint accepts." };
  }
  if (candidate?.type === "charset.unsupported") {
    return { status: 415, message: "The request uses an unsupported character encoding." };
  }
  return { status: 400, message: "The request body could not be parsed." };
}
