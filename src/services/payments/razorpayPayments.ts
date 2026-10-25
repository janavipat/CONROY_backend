import { supabaseAdmin } from "../../lib/supabase.js";
import { ApiError } from "../../middleware/errors.js";
import { persistOrder, type ResolvedCart, type ShipAddress } from "../../lib/pricing.js";
import { fetchRazorpayOrderPayments, fetchRazorpayPayment, type RazorpayPayment } from "../../lib/razorpay.js";
import { isMissingTableError } from "../../lib/dbCompat.js";

/**
 * Online payments, made safe.
 *
 * The old flow trusted the browser twice: the cart it sent at verification
 * decided what was ordered, and a valid signature alone made the order
 * "paid". Now:
 *
 *  1. POST /payments/razorpay/order stores a payment_intent — the server-
 *     priced cart and exact amount — keyed by the Razorpay order id.
 *  2. Verification (browser callback, webhook or reconciliation, all through
 *     confirmRazorpayPayment) asks Razorpay for the payment and accepts it
 *     only if it is captured, for this Razorpay order, for exactly the stored
 *     amount and currency. The order is built from the stored cart.
 *  3. A payment can produce at most one order: the intent is claimed with a
 *     conditional update, and orders.razorpay_payment_id is unique.
 */

export interface PaymentContact {
  email?: string | null;
  fullName?: string | null;
  phone?: string | null;
  shippingAddress?: string | null;
  shipAddress?: ShipAddress | null;
}

export interface PaymentIntentRow {
  id: string;
  razorpay_order_id: string;
  amount_paise: number;
  currency: string;
  cart: ResolvedCart;
  subtotal: number;
  discount: number;
  offer_code: string | null;
  contact: PaymentContact | null;
  status: "created" | "processing" | "paid" | "failed" | "expired";
  order_id: string | null;
  razorpay_payment_id: string | null;
  extra_payment_ids: string[] | null;
  updated_at: string;
  created_at: string;
}

/** A claim older than this is presumed abandoned (process killed mid-way). */
const STALE_PROCESSING_MS = 2 * 60_000;

export class PaymentIntentsUnavailable extends ApiError {
  constructor() {
    super(503, "Online payment is temporarily unavailable. Please choose Cash on Delivery or try again later.");
  }
}

/** Records the server-priced cart for a freshly created Razorpay order. */
export async function createPaymentIntent(params: {
  razorpayOrderId: string;
  amountPaise: number;
  currency: string;
  cart: ResolvedCart;
  discount: number;
  offerCode: string | null;
  contact?: PaymentContact | null;
}): Promise<PaymentIntentRow> {
  const { data, error } = await supabaseAdmin
    .from("payment_intents")
    .insert({
      razorpay_order_id: params.razorpayOrderId,
      amount_paise: params.amountPaise,
      currency: params.currency,
      cart: params.cart,
      subtotal: params.cart.subtotal,
      discount: params.discount,
      offer_code: params.offerCode,
      contact: params.contact ?? null,
      status: "created",
    })
    .select()
    .single();
  if (error) {
    // Fail closed: without the intent there's nothing trustworthy to verify against.
    if (isMissingTableError(error)) throw new PaymentIntentsUnavailable();
    throw new ApiError(500, error.message);
  }
  return data as PaymentIntentRow;
}

async function loadIntent(razorpayOrderId: string): Promise<PaymentIntentRow | null> {
  const { data, error } = await supabaseAdmin
    .from("payment_intents")
    .select("*")
    .eq("razorpay_order_id", razorpayOrderId)
    .maybeSingle();
  if (error) {
    if (isMissingTableError(error)) throw new PaymentIntentsUnavailable();
    throw new ApiError(500, error.message);
  }
  return (data as PaymentIntentRow | null) ?? null;
}

async function loadOrder(orderId: string) {
  const { data, error } = await supabaseAdmin.from("orders").select("*, items:order_items(*)").eq("id", orderId).maybeSingle();
  if (error) throw new ApiError(500, error.message);
  return data as Record<string, unknown> | null;
}

async function orderByPaymentId(paymentId: string) {
  const { data } = await supabaseAdmin
    .from("orders")
    .select("*, items:order_items(*)")
    .eq("razorpay_payment_id", paymentId)
    .maybeSingle();
  return (data as Record<string, unknown> | null) ?? null;
}

export type PaymentProblem = "not_captured_yet" | "failed" | "mismatch";

/** Checks a Razorpay payment against the stored intent. Null = acceptable. */
export function paymentProblem(payment: RazorpayPayment, intent: PaymentIntentRow): { kind: PaymentProblem; message: string } | null {
  if (payment.order_id !== intent.razorpay_order_id) {
    return { kind: "mismatch", message: "This payment belongs to a different order." };
  }
  if (payment.status === "failed") return { kind: "failed", message: "The payment failed." };
  if (payment.status === "authorized" || payment.status === "created") {
    return { kind: "not_captured_yet", message: "The payment has not been captured yet." };
  }
  if (payment.status !== "captured" || !payment.captured) {
    return { kind: "mismatch", message: `The payment is not in a payable state (${payment.status}).` };
  }
  if (payment.amount !== intent.amount_paise || payment.currency !== intent.currency) {
    return { kind: "mismatch", message: "The amount paid does not match this order." };
  }
  return null;
}

export interface ConfirmResult {
  order: Record<string, unknown>;
  /** True when this call found the order already created (replay/duplicate). */
  idempotent: boolean;
  /** Set when a second, different captured payment arrived for an already-paid intent. */
  duplicatePaymentId?: string;
}

/**
 * The only path that turns a Razorpay payment into a paid order. Safe to call
 * any number of times, concurrently, from the browser callback, the webhook
 * and the reconciliation job.
 */
export async function confirmRazorpayPayment(params: {
  razorpayOrderId: string;
  razorpayPaymentId: string;
  /** Contact/address from the browser — only fills fields the intent lacks. */
  contactFallback?: PaymentContact | null;
  source: "verify" | "webhook" | "reconcile";
}): Promise<ConfirmResult> {
  const intent = await loadIntent(params.razorpayOrderId);
  if (!intent) throw new ApiError(404, "Unknown payment order.");

  // Already turned into an order?
  if (intent.order_id) {
    const order = await loadOrder(intent.order_id);
    if (!order) throw new ApiError(500, "Payment recorded but its order is missing — contact support.");
    if (intent.razorpay_payment_id === params.razorpayPaymentId) return { order, idempotent: true };
    // A second payment against the same Razorpay order (e.g. paid twice).
    await recordExtraPayment(intent, params.razorpayPaymentId);
    return { order, idempotent: true, duplicatePaymentId: params.razorpayPaymentId };
  }

  // Ask Razorpay — never trust the caller about money.
  const payment = await fetchRazorpayPayment(params.razorpayPaymentId);
  const problem = paymentProblem(payment, intent);
  if (problem) {
    if (problem.kind === "failed") await markIntent(intent.id, "failed", problem.message, ["created"]);
    if (problem.kind === "mismatch") {
      // Money may have been taken for the wrong amount: keep it visible for a
      // refund decision rather than silently dropping it.
      console.error(`PAYMENT MISMATCH: ${params.razorpayPaymentId} for ${intent.razorpay_order_id} — ${problem.message}`);
      await markIntent(intent.id, "failed", `MISMATCH ${params.razorpayPaymentId}: ${problem.message}`, ["created"]);
    }
    if (problem.kind === "not_captured_yet") throw new ApiError(409, problem.message, { code: "NOT_CAPTURED_YET" });
    throw new ApiError(400, problem.message, { code: problem.kind === "failed" ? "PAYMENT_FAILED" : "PAYMENT_MISMATCH" });
  }

  // Claim the intent so only one caller creates the order.
  const claimed = await claimIntent(intent);
  if (!claimed) {
    const fresh = await loadIntent(params.razorpayOrderId);
    if (fresh?.order_id) {
      const order = await loadOrder(fresh.order_id);
      if (order) return { order, idempotent: true };
    }
    throw new ApiError(409, "This payment is being processed. Please retry in a moment.", { code: "IN_PROGRESS" });
  }

  const contact: PaymentContact = { ...(params.contactFallback ?? {}), ...stripEmpty(intent.contact ?? {}) };

  let order: Record<string, unknown>;
  try {
    order = (await persistOrder({
      email: contact.email ?? "",
      fullName: contact.fullName ?? null,
      phone: contact.phone ?? null,
      shippingAddress: contact.shippingAddress ?? null,
      shipAddress: contact.shipAddress ?? null,
      status: "paid",
      cart: intent.cart,
      discount: intent.discount,
      offerCode: intent.offer_code,
      payment: {
        provider: "razorpay",
        razorpay_order_id: intent.razorpay_order_id,
        razorpay_payment_id: payment.id,
      },
    })) as Record<string, unknown>;
  } catch (err) {
    // The unique payment index fired: a concurrent caller won. Link to theirs.
    if (err instanceof ApiError && (err.details as { code?: string } | undefined)?.code === "DUPLICATE_PAYMENT") {
      const existing = await orderByPaymentId(payment.id);
      if (existing) {
        await finishIntent(intent.id, existing.id as string, payment.id);
        return { order: existing, idempotent: true };
      }
    }
    await markIntent(intent.id, "created", err instanceof Error ? err.message : String(err), ["processing"]);
    throw err;
  }

  await finishIntent(intent.id, order.id as string, payment.id);
  return { order, idempotent: false };
}

function stripEmpty(c: PaymentContact): PaymentContact {
  return Object.fromEntries(Object.entries(c).filter(([, v]) => v !== undefined && v !== null && v !== "")) as PaymentContact;
}

async function claimIntent(intent: PaymentIntentRow): Promise<boolean> {
  const now = new Date().toISOString();
  const { data } = await supabaseAdmin
    .from("payment_intents")
    .update({ status: "processing", updated_at: now })
    .eq("id", intent.id)
    .in("status", ["created", "failed"])
    .is("order_id", null)
    .select("id")
    .maybeSingle();
  if (data) return true;

  // Reclaim a claim abandoned by a killed process.
  const staleBefore = new Date(Date.now() - STALE_PROCESSING_MS).toISOString();
  const { data: reclaimed } = await supabaseAdmin
    .from("payment_intents")
    .update({ status: "processing", updated_at: now })
    .eq("id", intent.id)
    .eq("status", "processing")
    .is("order_id", null)
    .lt("updated_at", staleBefore)
    .select("id")
    .maybeSingle();
  return Boolean(reclaimed);
}

async function finishIntent(intentId: string, orderId: string, paymentId: string): Promise<void> {
  const { error } = await supabaseAdmin
    .from("payment_intents")
    .update({ status: "paid", order_id: orderId, razorpay_payment_id: paymentId, updated_at: new Date().toISOString(), last_error: null })
    .eq("id", intentId);
  if (error) console.error(`Payment intent ${intentId} paid (order ${orderId}) but not marked:`, error.message);
}

async function markIntent(intentId: string, status: PaymentIntentRow["status"], lastError: string, fromStatuses: string[]): Promise<void> {
  await supabaseAdmin
    .from("payment_intents")
    .update({ status, last_error: lastError, updated_at: new Date().toISOString() })
    .eq("id", intentId)
    .in("status", fromStatuses);
}

async function recordExtraPayment(intent: PaymentIntentRow, paymentId: string): Promise<void> {
  const extras = new Set(intent.extra_payment_ids ?? []);
  if (extras.has(paymentId)) return;
  extras.add(paymentId);
  console.error(`DUPLICATE PAYMENT: Razorpay order ${intent.razorpay_order_id} already paid; payment ${paymentId} needs a refund decision.`);
  await supabaseAdmin
    .from("payment_intents")
    .update({ extra_payment_ids: [...extras], updated_at: new Date().toISOString() })
    .eq("id", intent.id);
}

/** Webhook payment.failed: record it, unless the intent has already moved on. */
export async function recordPaymentFailed(razorpayOrderId: string, reason: string): Promise<void> {
  const intent = await loadIntent(razorpayOrderId);
  if (!intent) return;
  await markIntent(intent.id, "failed", reason, ["created"]);
}

/**
 * Finds payments that were captured but never confirmed (browser closed,
 * callback lost, webhook not configured) and confirms them; expires intents
 * that never got a payment. Never refunds or captures anything.
 */
export async function reconcilePendingPayments(limit = 25): Promise<{ checked: number; confirmed: number; expired: number }> {
  const youngest = new Date(Date.now() - 10 * 60_000).toISOString();
  const { data, error } = await supabaseAdmin
    .from("payment_intents")
    .select("*")
    .in("status", ["created", "processing", "failed"])
    .is("order_id", null)
    .lt("created_at", youngest)
    .order("created_at", { ascending: true })
    .limit(limit);
  if (error) {
    if (isMissingTableError(error)) return { checked: 0, confirmed: 0, expired: 0 };
    throw new ApiError(500, error.message);
  }

  let confirmed = 0;
  let expired = 0;
  for (const intent of (data ?? []) as PaymentIntentRow[]) {
    try {
      const payments = await fetchRazorpayOrderPayments(intent.razorpay_order_id);
      const captured = payments.find((p) => p.status === "captured");
      if (captured) {
        await confirmRazorpayPayment({ razorpayOrderId: intent.razorpay_order_id, razorpayPaymentId: captured.id, source: "reconcile" });
        confirmed++;
      } else if (Date.now() - new Date(intent.created_at).getTime() > 24 * 3_600_000) {
        await markIntent(intent.id, "expired", "No captured payment within 24h.", ["created", "failed"]);
        expired++;
      }
    } catch (err) {
      console.warn(`Reconcile: intent ${intent.id} not settled:`, err instanceof Error ? err.message : err);
    }
  }
  return { checked: data?.length ?? 0, confirmed, expired };
}
