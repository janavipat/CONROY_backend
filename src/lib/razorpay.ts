import crypto from "node:crypto";
import { env } from "../config/env.js";
import { ApiError } from "../middleware/errors.js";

/** True once both Razorpay keys are present — otherwise checkout runs in demo mode. */
export const razorpayConfigured = Boolean(env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET);

const RAZORPAY_API = "https://api.razorpay.com/v1";

export interface RazorpayOrder {
  id: string;
  amount: number; // in the smallest currency unit (paise)
  currency: string;
  status: string;
  receipt?: string;
}

/**
 * Creates a Razorpay order via the REST API. The amount is authoritative — it
 * is computed server-side from the DB, never taken from the client.
 *
 * @param amountInInr whole-rupee amount (converted to paise here)
 * @param currency    ISO currency (INR)
 * @param receipt     our internal reference (shown in the Razorpay dashboard)
 */
/**
 * Deadline for a Razorpay call. Comfortably above a normal response and well
 * inside the platform request budget, so a slow gateway fails fast enough for
 * the shopper to retry rather than sitting on a spinner.
 */
const REQUEST_TIMEOUT_MS = 15_000;

export async function createRazorpayOrder(
  amountInInr: number,
  currency: string,
  receipt: string,
): Promise<RazorpayOrder> {
  const auth = Buffer.from(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`).toString("base64");

  let res: Response;
  try {
    res = await fetch(`${RAZORPAY_API}/orders`, {
      method: "POST",
      headers: {
        Authorization: `Basic ${auth}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        amount: Math.round(amountInInr * 100), // rupees → paise
        currency,
        receipt,
        payment_capture: 1, // auto-capture on success
      }),
      /*
       * Without a deadline this request can hang for as long as the platform
       * allows, holding a checkout function open until it is killed — the
       * shopper waits, and nothing records why. An abort surfaces as a 504 the
       * customer can act on by retrying.
       */
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    // Never leave the caller unsure whether an order was created: this branch
    // means the request did not complete, so no Razorpay order exists.
    const timedOut = err instanceof Error && err.name === "TimeoutError";
    throw new ApiError(
      504,
      timedOut
        ? "Razorpay did not respond in time. Please try again."
        : "Could not reach Razorpay. Please try again.",
    );
  }

  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new ApiError(502, `Razorpay order creation failed: ${res.status} ${detail}`.trim());
  }

  return (await res.json()) as RazorpayOrder;
}

/**
 * Verifies the payment signature returned by Razorpay Checkout. The signature is
 * an HMAC-SHA256 of `${order_id}|${payment_id}` keyed with the secret. Uses a
 * constant-time comparison to avoid timing leaks.
 */
export function verifyRazorpaySignature(params: {
  razorpayOrderId: string;
  razorpayPaymentId: string;
  razorpaySignature: string;
}): boolean {
  const expected = crypto
    .createHmac("sha256", env.RAZORPAY_KEY_SECRET)
    .update(`${params.razorpayOrderId}|${params.razorpayPaymentId}`)
    .digest("hex");

  const a = Buffer.from(expected);
  const b = Buffer.from(params.razorpaySignature);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/* ───────────────────── Server-side payment verification ───────────────────── */

/** The fields of a Razorpay payment this backend relies on. */
export interface RazorpayPayment {
  id: string;
  order_id: string | null;
  status: "created" | "authorized" | "captured" | "refunded" | "failed" | string;
  captured: boolean;
  amount: number; // paise
  currency: string;
  amount_refunded?: number;
  method?: string;
  created_at?: number;
}

async function razorpayGet<T>(path: string): Promise<T> {
  const auth = Buffer.from(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`).toString("base64");
  let res: Response;
  try {
    res = await fetch(`${RAZORPAY_API}${path}`, {
      headers: { Authorization: `Basic ${auth}` },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new ApiError(503, "Could not reach Razorpay to confirm the payment. Please retry.");
  }
  if (res.status === 404) throw new ApiError(404, "Razorpay does not know this payment.");
  if (!res.ok) throw new ApiError(502, `Razorpay lookup failed: ${res.status}`);
  return (await res.json()) as T;
}

/**
 * Asks Razorpay directly for a payment. A valid checkout signature proves the
 * callback wasn't forged; only this proves the money was actually captured,
 * and for how much.
 */
export function fetchRazorpayPayment(paymentId: string): Promise<RazorpayPayment> {
  return razorpayGet<RazorpayPayment>(`/payments/${encodeURIComponent(paymentId)}`);
}

/** All payments attempted against one Razorpay order (for reconciliation). */
export async function fetchRazorpayOrderPayments(orderId: string): Promise<RazorpayPayment[]> {
  const body = await razorpayGet<{ items?: RazorpayPayment[] }>(`/orders/${encodeURIComponent(orderId)}/payments`);
  return body.items ?? [];
}

/**
 * Verifies a Razorpay webhook: X-Razorpay-Signature is an HMAC-SHA256 of the
 * exact raw request body, keyed with the webhook secret (a different secret
 * from the API key secret).
 */
export function verifyRazorpayWebhookSignature(rawBody: Buffer | undefined, signature: string | undefined): boolean {
  if (!env.RAZORPAY_WEBHOOK_SECRET || !rawBody || !signature) return false;
  const expected = Buffer.from(
    crypto.createHmac("sha256", env.RAZORPAY_WEBHOOK_SECRET).update(rawBody).digest("hex"),
  );
  const given = Buffer.from(signature);
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}
