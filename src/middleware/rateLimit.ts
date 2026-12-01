import type { NextFunction, Request, Response } from "express";
import { supabaseAdmin } from "../lib/supabase.js";
import { ApiError } from "./errors.js";

/**
 * Rate limiting that holds across instances.
 *
 * express-rate-limit's default store counts in process memory, which on
 * serverless means each instance counts only its own requests: the real ceiling
 * was the configured limit multiplied by however many instances happened to be
 * running, and a burst spread across new instances passed straight through.
 *
 * Counting in the database fixes that, at the cost of a write per request — so
 * it is applied deliberately, to the endpoints where the request itself is
 * expensive or abusable (sending an OTP spends money on WhatsApp; creating an
 * order talks to a courier), not to every read. The per-instance limiter stays
 * in front of everything as a coarse backstop.
 */

/** Fails open. A limiter that 500s under database trouble turns a slow moment
 *  into an outage; letting requests through is the safer failure. */
async function allow(key: string, windowSeconds: number, max: number): Promise<boolean> {
  const { data, error } = await supabaseAdmin.rpc("bump_rate_limit", {
    p_key: key,
    p_window_s: windowSeconds,
    p_max: max,
  });

  if (error) {
    // Missing function (migration not yet run) is expected during a deploy
    // window and must not take the store down.
    console.warn(`Rate limit check skipped for ${key}:`, error.message);
    return true;
  }
  return data !== false;
}

/**
 * The phone in the body, normalised to its last 10 digits — "98765 43210",
 * "+919876543210" and "09876543210" are one number and share one budget
 * (they used to get three).
 */
export function normalisedPhoneKey(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const digits = raw.replace(/\D/g, "");
  if (digits.length < 6) return null;
  return `phone:${digits.slice(-10)}`;
}

/** An IP may make this many times the per-phone budget (shared networks). */
const IP_MULTIPLIER = 5;

/**
 * The budgets a request is counted against: the (normalised) phone, so one
 * number cannot get more OTPs by switching networks, AND the IP, so one
 * client cannot get unlimited OTPs by rotating numbers. Coarse on purpose —
 * a brake on abuse, not authentication.
 */
function callerBudgets(req: Request, max: number): { key: string; max: number }[] {
  const budgets = [{ key: `ip:${req.ip ?? "unknown"}`, max: max * IP_MULTIPLIER }];
  const phone = normalisedPhoneKey(req.body?.phone);
  if (phone) budgets.unshift({ key: phone, max });
  else budgets[0].max = max;
  return budgets;
}

export interface SharedLimitOptions {
  /** Window length in seconds. */
  windowSeconds: number;
  /** Requests allowed per key per window. */
  max: number;
  /** Distinguishes one endpoint's budget from another's. */
  bucket: string;
  /** Shown to the caller when the limit is hit. */
  message?: string;
}

export function sharedRateLimit(options: SharedLimitOptions) {
  const { windowSeconds, max, bucket, message } = options;

  return async function limiter(req: Request, _res: Response, next: NextFunction) {
    try {
      let ok = true;
      for (const b of callerBudgets(req, max)) {
        if (!(await allow(`${bucket}:${b.key}`, windowSeconds, b.max))) ok = false;
      }
      if (!ok) {
        throw new ApiError(429, message ?? "Too many requests. Please wait a moment and try again.");
      }
      next();
    } catch (err) {
      // An ApiError is the limit doing its job; anything else is the limiter
      // itself failing, which must not block the request.
      if (err instanceof ApiError) return next(err);
      console.warn("Rate limiter error (allowing request):", err);
      next();
    }
  };
}
