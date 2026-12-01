import type { NextFunction, Request, Response } from "express";
import { env } from "../config/env.js";
import { ApiError } from "./errors.js";
import { safeEqual } from "../lib/safeEqual.js";

/**
 * Protects /api/admin/* routes with a shared admin key sent as `x-admin-key`,
 * compared in constant time.
 *
 * ADMIN_KEY unset: open in development only (a startup warning is logged).
 * In production the admin API is CLOSED instead — a missing key used to leave
 * every order, customer and setting open to anyone.
 */
export function requireAdmin(req: Request, _res: Response, next: NextFunction) {
  if (!env.ADMIN_KEY) {
    if (env.NODE_ENV === "production") throw new ApiError(503, "Admin access is not configured.");
    return next(); // development convenience only
  }
  if (safeEqual(req.header("x-admin-key"), env.ADMIN_KEY)) return next();
  throw new ApiError(401, "Admin authentication required.");
}
