import type { NextFunction, Request, Response } from "express";
import { ZodError } from "zod";
import { env } from "../config/env.js";

/** Application error with an HTTP status code. */
export class ApiError extends Error {
  status: number;
  details?: unknown;
  constructor(status: number, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

export const notFound = (req: Request, res: Response) => {
  res.status(404).json({ ok: false, error: `Route not found: ${req.method} ${req.originalUrl}` });
};

/* eslint-disable-next-line @typescript-eslint/no-unused-vars */
export const errorHandler = (
  err: unknown,
  _req: Request,
  res: Response,
  _next: NextFunction,
) => {
  if (err instanceof ZodError) {
    return res.status(422).json({
      ok: false,
      error: "Validation failed",
      details: err.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
    });
  }

  // In production a server error's text (often a raw database or provider
  // message) stays in the log; the client gets a generic one.
  const hideInternals = env.NODE_ENV === "production";

  if (err instanceof ApiError) {
    if (err.status >= 500 && hideInternals) {
      console.error(`API error ${err.status}:`, err.message);
      return res.status(err.status).json({ ok: false, error: "Something went wrong on our side. Please try again." });
    }
    return res.status(err.status).json({ ok: false, error: err.message, details: err.details });
  }

  console.error("Unhandled error:", err);
  const message = hideInternals ? "Something went wrong on our side. Please try again." : err instanceof Error ? err.message : "Internal server error";
  return res.status(500).json({ ok: false, error: message });
};
