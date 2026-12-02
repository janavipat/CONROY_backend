import crypto from "node:crypto";
import { supabaseAdmin } from "./supabase.js";
import { env } from "../config/env.js";

/**
 * One-time passwords, stored in the database.
 *
 * This used to be a Map in process memory. On serverless that is a coin toss:
 * the instance that sent the code is not necessarily the instance that receives
 * the verification, so a customer who did everything right was told "no code
 * was requested for this number". It worked in testing only because low traffic
 * keeps a single instance warm, and would have failed more often the busier the
 * store got.
 *
 * The code is hashed rather than stored in the clear. It is short-lived and low
 * value, but it is still a credential sitting in the same database as the
 * orders, and a constant-time comparison of hashes costs nothing.
 */

/**
 * How long a code is valid (OTP_TTL_MINUTES, default 5). It was 1 minute —
 * shorter than a WhatsApp delivery plus switching apps can take, so a code
 * that did arrive was often already expired. Keep it in line with the expiry
 * stated by the approved WhatsApp authentication template.
 */
export const OTP_TTL_MS = env.OTP_TTL_MINUTES * 60 * 1000;
const TTL_MS = OTP_TTL_MS;
const MAX_ATTEMPTS = 5;

/** Cryptographically-random 6-digit code (100000–999999). */
export function generateOtp(): string {
  return String(crypto.randomInt(100000, 1000000));
}

function hash(code: string): string {
  return crypto.createHash("sha256").update(code).digest("hex");
}

/** Compares without leaking how much of the code matched. */
function sameHash(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

/**
 * Stores a freshly issued code, replacing any previous one for this phone.
 *
 * Throws if it cannot be stored: the caller has already sent the message, and
 * silently failing here would leave the customer holding a code that could
 * never be verified.
 */
export async function saveOtp(phone: string, code: string): Promise<void> {
  const { error } = await supabaseAdmin.from("otp_codes").upsert(
    {
      phone,
      code_hash: hash(code),
      expires_at: new Date(Date.now() + TTL_MS).toISOString(),
      attempts: 0,
      created_at: new Date().toISOString(),
    },
    { onConflict: "phone" },
  );
  if (error) {
    console.error("OTP not stored:", error.message);
    throw new Error("Could not store the verification code.");
  }

  // Opportunistic cleanup — cheap, indexed, and keeps the table from growing
  // without needing a scheduled job.
  void supabaseAdmin
    .from("otp_codes")
    .delete()
    .lt("expires_at", new Date(Date.now() - TTL_MS).toISOString())
    .then(({ error: cleanupError }) => {
      if (cleanupError) console.warn("Expired OTP cleanup failed:", cleanupError.message);
    });
}

/**
 * Verifies a code, enforcing expiry and attempt limits. Consumes it on success.
 *
 * Reasons are deliberately the same strings the in-memory version returned, so
 * the messages a customer sees do not change.
 */
export async function checkOtp(
  phone: string,
  code: string,
): Promise<{ ok: boolean; reason?: string }> {
  const { data, error } = await supabaseAdmin
    .from("otp_codes")
    .select("code_hash, expires_at, attempts")
    .eq("phone", phone)
    .maybeSingle();

  if (error) {
    console.error("OTP lookup failed:", error.message);
    return { ok: false, reason: "We couldn't verify that code. Please try again." };
  }

  const entry = data as { code_hash: string; expires_at: string; attempts: number } | null;
  if (!entry) {
    return { ok: false, reason: "No code was requested for this number, or it has expired." };
  }

  if (Date.now() > new Date(entry.expires_at).getTime()) {
    await supabaseAdmin.from("otp_codes").delete().eq("phone", phone);
    return { ok: false, reason: "The code has expired. Please request a new one." };
  }

  if (entry.attempts >= MAX_ATTEMPTS) {
    await supabaseAdmin.from("otp_codes").delete().eq("phone", phone);
    return { ok: false, reason: "Too many incorrect attempts. Please request a new code." };
  }

  if (!sameHash(entry.code_hash, hash(code))) {
    // Counted before returning, so guesses are limited even when they arrive
    // faster than one request at a time.
    await supabaseAdmin
      .from("otp_codes")
      .update({ attempts: entry.attempts + 1 })
      .eq("phone", phone);
    return { ok: false, reason: "Invalid code." };
  }

  await supabaseAdmin.from("otp_codes").delete().eq("phone", phone); // one-time use
  return { ok: true };
}
