import type { NextFunction, Request, Response } from "express";
import { env } from "../config/env.js";
import { bearerToken, customerSessionsConfigured, verifyCustomerSession } from "../lib/customerSession.js";

declare module "express-serve-static-core" {
  interface Request {
    /** The phone number proven by a signed customer session (E.164). */
    customerPhone?: string;
  }
}

/**
 * Where the customer's identity is read from by each controller. The
 * middleware overwrites these with the session's phone, so a request can only
 * ever act on its own account — whatever phone number it supplied.
 */
export type IdentityField = "query.phone" | "body.phone" | "query.customerPhone" | "body.customerPhone";

/**
 * Requires a valid signed customer session (see lib/customerSession.ts) and
 * binds the listed request fields to the session's phone.
 *
 * With CUSTOMER_AUTH_REQUIRED=false this is a no-op — the legacy phone-only
 * behaviour — kept only as a rollback switch for the frontend rollout.
 */
export function requireCustomer(...bind: IdentityField[]) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!env.customerAuthRequired) return next();

    if (!customerSessionsConfigured()) {
      res.status(503).json({ ok: false, error: "Sign-in is temporarily unavailable." });
      return;
    }

    const claims = verifyCustomerSession(bearerToken(req.headers.authorization));
    if (!claims) {
      res.status(401).json({ ok: false, error: "Please sign in again to continue." });
      return;
    }

    req.customerPhone = claims.phone;
    for (const field of bind) {
      const [where, key] = field.split(".") as ["query" | "body", string];
      if (where === "query") {
        (req.query as Record<string, unknown>)[key] = claims.phone;
      } else {
        if (!req.body || typeof req.body !== "object") req.body = {};
        (req.body as Record<string, unknown>)[key] = claims.phone;
      }
    }
    next();
  };
}

/**
 * Ownership check for a single record, used by controllers that look a
 * record up by id. Only enforced when customer auth is on; returns true when
 * the record may be shown to this request.
 */
export function ownsRecord(req: Request, recordPhone: string | null | undefined): boolean {
  if (!env.customerAuthRequired) return true;
  return Boolean(req.customerPhone) && recordPhone === req.customerPhone;
}
