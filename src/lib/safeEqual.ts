import crypto from "node:crypto";

/**
 * Constant-time comparison of two secrets (admin key, cron secret). Both are
 * hashed first, so the comparison takes the same time whatever their lengths
 * and never short-circuits on the first differing character.
 */
export function safeEqual(given: string | undefined | null, expected: string | undefined | null): boolean {
  if (!given || !expected) return false;
  const a = crypto.createHash("sha256").update(given, "utf8").digest();
  const b = crypto.createHash("sha256").update(expected, "utf8").digest();
  return crypto.timingSafeEqual(a, b);
}
