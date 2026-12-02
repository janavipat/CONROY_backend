import type { NextFunction, Request, Response } from "express";
import { env } from "../config/env.js";
import { bearerToken, customerSessionsConfigured, looksSigned, verifyCustomerSession } from "../lib/customerSession.js";

declare module "express-serve-static-core" {
  interface Request {
    /** The phone number proven by a signed customer session (E.164). */
    customerPhone?: string;
  }
}

/**
 * Where the customer's identity is read from by each controller. When a valid
 * session is present the middleware overwrites these with the session's
 * phone, so the request can only act on its own account — whatever phone
 * number it supplied.
 */
export type IdentityField = "query.phone" | "body.phone" | "query.customerPhone" | "body.customerPhone";

function bind(req: Request, phone: string, fields: IdentityField[]): void {
  req.customerPhone = phone;
  for (const field of fields) {
    const [where, key] = field.split(".") as ["query" | "body", string];
    if (where === "query") {
      (req.query as Record<string, unknown>)[key] = phone;
    } else {
      if (!req.body || typeof req.body !== "object") req.body = {};
      (req.body as Record<string, unknown>)[key] = phone;
    }
  }
}

/**
 * Customer authentication with a staged rollout (CUSTOMER_AUTH_MODE):
 *
 *  off     — legacy behaviour, nothing checked or bound.
 *  soft    — a valid signed session is bound (its phone wins over the
 *            request's); a request without one proceeds as before, so the
 *            current frontend keeps working. A *signed* session that fails
 *            verification (tampered/expired) is rejected with 401 — it is
 *            never silently downgraded to "anonymous".
 *  enforce — a valid signed session is required.
 */
export function requireCustomer(...fields: IdentityField[]) {
  return (req: Request, res: Response, next: NextFunction) => {
    const mode = env.customerAuthMode;
    if (mode === "off") return next();

    const token = bearerToken(req.headers.authorization);
    const claims = verifyCustomerSession(token);
    if (claims) {
      bind(req, claims.phone, fields);
      return next();
    }

    if (mode === "soft") {
      if (token && looksSigned(token) && customerSessionsConfigured()) {
        res.status(401).json({ ok: false, error: "Your session has expired. Please sign in again." });
        return;
      }
      return next(); // legacy request (no session, or a pre-rollout opaque token)
    }

    // enforce
    if (!customerSessionsConfigured()) {
      res.status(503).json({ ok: false, error: "Sign-in is temporarily unavailable." });
      return;
    }
    res.status(401).json({ ok: false, error: "Please sign in again to continue." });
  };
}

/**
 * A valid signed customer session is REQUIRED — whatever CUSTOMER_AUTH_MODE
 * says. For purchasing and cancelling: guests cannot buy, and a direct API
 * call can't act for a phone number it merely names (the session's phone is
 * bound over any phone in the request).
 */
export function requireSignedIn(...fields: IdentityField[]) {
  return (req: Request, res: Response, next: NextFunction) => {
    const claims = verifyCustomerSession(bearerToken(req.headers.authorization));
    if (claims) {
      bind(req, claims.phone, fields);
      return next();
    }
    if (!customerSessionsConfigured()) {
      res.status(503).json({ ok: false, error: "Sign-in is temporarily unavailable." });
      return;
    }
    res.status(401).json({ ok: false, code: "SIGN_IN_REQUIRED", error: "Please sign in to continue." });
  };
}

/**
 * Ownership check for a single record looked up by id. A request with a
 * verified session may only see its own records (in every mode); without one,
 * only the legacy modes allow it.
 */
export function ownsRecord(req: Request, recordPhone: string | null | undefined): boolean {
  if (req.customerPhone) return recordPhone === req.customerPhone;
  return env.customerAuthMode !== "enforce";
}
