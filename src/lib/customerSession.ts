import crypto from "node:crypto";
import { env } from "../config/env.js";

/**
 * Signed customer sessions.
 *
 * The OTP flow used to hand back `crypto.randomUUID()` as an access token that
 * nothing ever stored or checked, so every customer endpoint trusted whatever
 * phone number the request carried. These tokens are stateless and signed:
 *
 *   v1.<base64url(JSON{ phone, iat, exp })>.<base64url(HMAC-SHA256)>
 *
 * keyed with CUSTOMER_SESSION_SECRET. Rotating that secret signs everyone out,
 * which is the intended revocation mechanism.
 */

export interface CustomerSessionClaims {
  phone: string;
  iat: number;
  exp: number;
}

const VERSION = "v1";

function sign(data: string, secret: string): string {
  return crypto.createHmac("sha256", secret).update(data).digest("base64url");
}

/** True when a usable (32+ character) session secret is configured. */
export function customerSessionsConfigured(): boolean {
  return env.sessionSecretOk;
}

/** True for tokens in this module's format (as opposed to legacy opaque ones). */
export function looksSigned(token: string): boolean {
  return token.startsWith(`${VERSION}.`) && token.split(".").length === 3;
}

/** Issues a session for a verified E.164 phone number. Throws if unconfigured. */
export function issueCustomerSession(phone: string, now = Date.now()): string {
  const secret = env.CUSTOMER_SESSION_SECRET;
  if (!env.sessionSecretOk) throw new Error("CUSTOMER_SESSION_SECRET is not configured (32+ characters).");
  const iat = Math.floor(now / 1000);
  const claims: CustomerSessionClaims = { phone, iat, exp: iat + env.CUSTOMER_SESSION_TTL_DAYS * 86_400 };
  const body = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${VERSION}.${body}.${sign(`${VERSION}.${body}`, secret)}`;
}

/** Returns the claims of a valid, unexpired token — otherwise null. Never throws. */
export function verifyCustomerSession(token: string | undefined | null, now = Date.now()): CustomerSessionClaims | null {
  const secret = env.CUSTOMER_SESSION_SECRET;
  if (!env.sessionSecretOk || !token) return null;
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== VERSION) return null;

  const expected = Buffer.from(sign(`${parts[0]}.${parts[1]}`, secret));
  const given = Buffer.from(parts[2]);
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return null;

  try {
    const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as CustomerSessionClaims;
    if (typeof claims.phone !== "string" || !claims.phone) return null;
    if (typeof claims.exp !== "number" || claims.exp * 1000 <= now) return null;
    return claims;
  } catch {
    return null;
  }
}

/** Pulls the token from `Authorization: Bearer <token>`. */
export function bearerToken(header: string | undefined): string | undefined {
  const m = header?.match(/^Bearer\s+(.+)$/i);
  return m?.[1]?.trim() || undefined;
}
