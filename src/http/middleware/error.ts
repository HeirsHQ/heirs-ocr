import type { NextFunction, Request, Response } from "express";
import { MulterError } from "multer";
import { ZodError } from "zod";

import { logger } from "../../observability/logger";
import { OcrError } from "../errors";

/**
 * Terminal error middleware. Renders every error to the one typed envelope
 * — never a raw provider error. Zod failures become INVALID_ARGS.
 */
export const errorHandler = (err: unknown, req: Request, res: Response, _next: NextFunction): void => {
  const requestId = req.requestId ?? "unknown";

  if (err instanceof OcrError) {
    res.status(err.status).json(err.toBody(requestId));
    return;
  }

  // Upload rejections from multer. Unmapped, an oversized file surfaced as a 500
  // "Internal server error" — telling the client to report a bug for what is their
  // own (fixable) request.
  if (err instanceof MulterError) {
    const tooLarge = err.code === "LIMIT_FILE_SIZE";
    const mapped = new OcrError(
      tooLarge ? "FILE_TOO_LARGE" : "INVALID_ARGS",
      tooLarge ? "Upload exceeds the maximum file size" : `Invalid upload: ${err.message}`,
    );
    res.status(mapped.status).json(mapped.toBody(requestId));
    return;
  }

  // Body-parser rejections (malformed JSON, oversized body) carry a 4xx status and a
  // `type`; they are client errors, not server faults.
  const parserStatus = bodyParserStatus(err);
  if (parserStatus !== undefined) {
    res.status(parserStatus).json({
      error: {
        code: parserStatus === 413 ? "FILE_TOO_LARGE" : "INVALID_ARGS",
        message: parserStatus === 413 ? "Request body is too large" : "Request body could not be parsed",
        requestId,
        retryable: false,
      },
    });
    return;
  }

  if (err instanceof ZodError) {
    res.status(400).json({
      error: {
        code: "INVALID_ARGS",
        message: "Request validation failed",
        requestId,
        retryable: false,
        details: err.issues,
      },
    });
    return;
  }

  logger.error("unhandled error", { requestId, err: err instanceof Error ? err.message : String(err) });
  // Unknown errors are server-side faults: 500 and NOT retryable. Labelling them
  // retryable (as EXTRACTION_FAILED did) invites clients to hammer a deterministic bug.
  res.status(500).json({
    error: { code: "INTERNAL", message: "Internal server error", requestId, retryable: false },
  });
};

/** The 4xx status of a body-parser error, or undefined for anything else. */
const bodyParserStatus = (err: unknown): number | undefined => {
  if (!err || typeof err !== "object") return undefined;
  const { status, type } = err as { status?: unknown; type?: unknown };
  if (typeof type !== "string" || (!type.startsWith("entity.") && !type.startsWith("request."))) return undefined;
  return typeof status === "number" && status >= 400 && status < 500 ? status : undefined;
};

/** 404 fallthrough. */
export const notFound = (req: Request, res: Response): void => {
  res.status(404).json({
    error: { code: "NOT_FOUND", message: "Route not found", requestId: req.requestId ?? "unknown", retryable: false },
  });
};
