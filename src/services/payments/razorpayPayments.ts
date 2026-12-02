import { supabaseAdmin } from "../../lib/supabase.js";
import { ApiError } from "../../middleware/errors.js";
import { confirmOrderFulfilment, persistOrder, type ResolvedCart, type ShipAddress } from "../../lib/pricing.js";
import { fetchRazorpayOrderPayments, fetchRazorpayPayment, type RazorpayPayment } from "../../lib/razorpay.js";
import { isMissingTableError } from "../../lib/dbCompat.js";
import { enqueueCreateShipmentJob } from "../shipping/jobs.js";

/**
 * Online payments, made safe.
 *
 *  1. POST /payments/razorpay/order stores a payment_intent — the server-
 *     priced cart, exact amount and the shopper's contact/delivery details —
 *     keyed by the Razorpay order id.
 *  2. Verification (browser callback, webhook or reconciliation, all through
 *     confirmRazorpayPayment) asks Razorpay for the payment and accepts it
 *     only if it is captured, for this Razorpay order, for exactly the stored
 *     amount and currency. The order is built from the stored cart.
 *  3. A payment produces at most one order: the intent is claimed with a
 *     conditional update, and orders.razorpay_payment_id / razorpay_order_id
 *     are unique.
 *  4. Anything that needs a person (unknown/mismatched/duplicate payments,
 *     missing delivery details) is written to payment_anomalies.
 */

export interface PaymentContact {
  email?: string | null;
  fullName?: string | null;
  phone?: string | null;
  shippingAddress?: string | null;
  shipAddress?: ShipAddress | null;
}

export type IntentStatus = "created" | "processing" | "paid" | "failed" | "expired" | "needs_review";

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
  status: IntentStatus;
  order_id: string | null;
  razorpay_payment_id: string | null;
  extra_payment_ids: string[] | null;
  last_checked_at?: string | null;
  updated_at: string;
  created_at: string;
}

/** A claim older than this is presumed abandoned (process killed mid-way). */
const STALE_PROCESSING_MS = 2 * 60_000;
/** How long a caller waits for a concurrent caller to finish the same payment. */
const CONCURRENT_WAIT_MS = 8_000;
/** Webhook/reconcile wait this long for the browser to supply delivery details. */
const CONTACT_GRACE_MS = 30 * 60_000;
/**
 * Courier head start after a verified payment. Shorter than COD checkout's:
 * the browser is waiting on this request (Razorpay lookup + booking must fit
 * the frontend's timeout); the job queue finishes anything slower.
 */
const PAYMENT_SHIPMENT_WAIT_MS = 5_000;
/** Statuses an intent can be claimed from once Razorpay confirms the capture. */
const CLAIMABLE: IntentStatus[] = ["created", "failed", "expired"];

export class PaymentIntentsUnavailable extends ApiError {
  constructor() {
    super(503, "Online payment is temporarily unavailable. Please choose Cash on Delivery or try again later.");
  }
}

/* ─────────────────────────────── Anomalies ─────────────────────────────── */

export type AnomalyKind = "unknown_order" | "amount_mismatch" | "extra_payment" | "missing_contact" | "out_of_stock";

/**
 * Records something a person must look at (usually: money taken that needs a
 * refund or a manual order). Best-effort — the table is optional
 * (payments-hardening.sql) — and always logged loudly.
 */
export async function recordPaymentAnomaly(a: {
  kind: AnomalyKind;
  razorpayOrderId?: string | null;
  razorpayPaymentId?: string | null;
  amountPaise?: number | null;
  orderId?: string | null;
  detail: string;
}): Promise<void> {
  console.error(`PAYMENT ANOMALY [${a.kind}] order=${a.razorpayOrderId ?? "-"} payment=${a.razorpayPaymentId ?? "-"}: ${a.detail}`);
  try {
    // Unique (kind, payment) in the migration: a retried webhook records it once.
    await supabaseAdmin.from("payment_anomalies").insert({
      kind: a.kind,
      razorpay_order_id: a.razorpayOrderId ?? null,
      razorpay_payment_id: a.razorpayPaymentId ?? null,
      amount_paise: a.amountPaise ?? null,
      order_id: a.orderId ?? null,
      detail: a.detail.slice(0, 1000),
    });
  } catch {
    /* logging only */
  }
}

/* ──────────────────────────────── Intents ──────────────────────────────── */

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

async function orderBy(column: "razorpay_payment_id" | "razorpay_order_id", value: string) {
  const { data } = await supabaseAdmin.from("orders").select("*, items:order_items(*)").eq(column, value).maybeSingle();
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

/** True when the contact has what a courier needs to deliver. */
export function hasDeliveryDetails(c: PaymentContact | null | undefined): boolean {
  const a = c?.shipAddress;
  return Boolean(a?.name && a.phone && a.line1 && a.city && a.state && a.pincode);
}

function stripEmpty(c: PaymentContact): PaymentContact {
  return Object.fromEntries(Object.entries(c ?? {}).filter(([, v]) => v !== undefined && v !== null && v !== "")) as PaymentContact;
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
  if (!intent) {
    // Started before this release (no intent), or not ours. Money may have
    // been taken: make it visible rather than silently acknowledging it.
    await recordPaymentAnomaly({
      kind: "unknown_order",
      razorpayOrderId: params.razorpayOrderId,
      razorpayPaymentId: params.razorpayPaymentId,
      detail: `No payment intent for this Razorpay order (source: ${params.source}). Check the payment and create the order or refund manually.`,
    });
    throw new ApiError(404, "We couldn't match this payment to an order. Our team has been notified — please contact support.");
  }

  if (intent.order_id) return alreadyConfirmed(intent, params);

  // Ask Razorpay — never trust the caller about money.
  const payment = await fetchRazorpayPayment(params.razorpayPaymentId);
  const problem = paymentProblem(payment, intent);
  if (problem) {
    if (problem.kind === "failed") await markIntent(intent.id, "failed", problem.message, ["created"]);
    if (problem.kind === "mismatch") {
      // Money may have been taken for the wrong amount: a person decides.
      await recordPaymentAnomaly({
        kind: "amount_mismatch",
        razorpayOrderId: intent.razorpay_order_id,
        razorpayPaymentId: params.razorpayPaymentId,
        amountPaise: payment.amount,
        detail: problem.message,
      });
      await markIntent(intent.id, "needs_review", `MISMATCH ${params.razorpayPaymentId}: ${problem.message}`, ["created", "failed", "expired"]);
    }
    if (problem.kind === "not_captured_yet") throw new ApiError(409, problem.message, { code: "NOT_CAPTURED_YET" });
    throw new ApiError(400, problem.message, { code: problem.kind === "failed" ? "PAYMENT_FAILED" : "PAYMENT_MISMATCH" });
  }

  const contact: PaymentContact = { ...stripEmpty(params.contactFallback ?? {}), ...stripEmpty(intent.contact ?? {}) };

  /*
   * A webhook or reconciliation can arrive before the browser has sent the
   * delivery details (older frontend). Give the browser time to supply them;
   * after the grace period create the order anyway (the money is taken) and
   * flag it for a person.
   */
  const missingDetails = !hasDeliveryDetails(contact);
  if (missingDetails && params.source !== "verify") {
    const age = Date.now() - new Date(intent.created_at).getTime();
    if (age < CONTACT_GRACE_MS) {
      throw new ApiError(409, "Waiting for the customer's delivery details.", { code: "AWAITING_DETAILS" });
    }
  }

  // Claim the intent so only one caller creates the order.
  if (!(await claimIntent(intent))) {
    const settled = await waitForOrder(params.razorpayOrderId);
    if (settled) return alreadyConfirmed(settled, params);
    throw new ApiError(409, "This payment is being processed. Please retry in a moment.", { code: "IN_PROGRESS" });
  }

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
      payment: { provider: "razorpay", razorpay_order_id: intent.razorpay_order_id, razorpay_payment_id: payment.id },
      // Don't hold the claim while the courier is called: finish the intent first.
      fulfilment: "defer",
      // Paid already: a shortfall can't refuse the order — it is held instead.
      reserveStock: "flag",
    })) as Record<string, unknown>;
  } catch (err) {
    // A unique payment index fired: a concurrent caller won. Link to theirs.
    if (err instanceof ApiError && (err.details as { code?: string } | undefined)?.code === "DUPLICATE_PAYMENT") {
      const existing = (await orderBy("razorpay_payment_id", payment.id)) ?? (await orderBy("razorpay_order_id", intent.razorpay_order_id));
      if (existing) {
        await finishIntent(intent.id, existing.id as string, existing.razorpay_payment_id as string);
        if (existing.razorpay_payment_id !== payment.id) await recordExtraPayment(intent, payment.id, payment.amount, existing.id as string);
        return { order: existing, idempotent: true, duplicatePaymentId: existing.razorpay_payment_id !== payment.id ? payment.id : undefined };
      }
    }
    await markIntent(intent.id, "created", err instanceof Error ? err.message : String(err), ["processing"]);
    throw err;
  }

  await finishIntent(intent.id, order.id as string, payment.id);

  if (missingDetails) {
    await recordPaymentAnomaly({
      kind: "missing_contact",
      razorpayOrderId: intent.razorpay_order_id,
      razorpayPaymentId: payment.id,
      orderId: order.id as string,
      detail: "Paid order created without complete delivery details; it can't ship until they are added.",
    });
  }

  /*
   * Stock ran out between payment start (checked) and confirmation (this
   * reservation lost the race). The money is captured, so the order exists —
   * but it is NOT sent to Shiprocket; it is flagged for a refund decision.
   */
  const shortfall = order.stockShortfall as { handle: string; requested: number; available: number }[] | undefined;
  if (shortfall?.length) {
    await recordPaymentAnomaly({
      kind: "out_of_stock",
      razorpayOrderId: intent.razorpay_order_id,
      razorpayPaymentId: payment.id,
      orderId: order.id as string,
      detail: `Paid, but out of stock at confirmation: ${shortfall.map((s) => `${s.handle} (wanted ${s.requested}, had ${s.available})`).join(", ")}. Not sent to the courier — refund or restock.`,
    });
    return { order, idempotent: false };
  }

  // Now the courier booking and confirmation message — after the claim is released.
  await confirmOrderFulfilment(
    {
      id: order.id as string,
      phone: (order.phone as string | null) ?? null,
      full_name: (order.full_name as string | null) ?? null,
      subtotal: order.subtotal as number,
      discount: (order.discount as number) ?? 0,
      currency: (order.currency as string) ?? "INR",
    },
    PAYMENT_SHIPMENT_WAIT_MS,
  );
  return { order, idempotent: false };
}

/** The intent already has its order: idempotent reply, plus late fixes. */
async function alreadyConfirmed(intent: PaymentIntentRow, params: { razorpayPaymentId: string; contactFallback?: PaymentContact | null }): Promise<ConfirmResult> {
  let order = await loadOrder(intent.order_id!);
  if (!order) throw new ApiError(500, "Payment recorded but its order is missing — contact support.");

  // The webhook may have created the order before the browser sent the
  // delivery details: fill in only what's missing, never overwrite.
  if (params.contactFallback && intent.razorpay_payment_id === params.razorpayPaymentId) {
    order = (await fillMissingContact(order, params.contactFallback)) ?? order;
  }

  if (intent.razorpay_payment_id === params.razorpayPaymentId) return { order, idempotent: true };

  // A second payment against the same Razorpay order (e.g. paid twice).
  const payment = await fetchRazorpayPayment(params.razorpayPaymentId).catch(() => null);
  if (payment && payment.order_id === intent.razorpay_order_id && payment.status === "captured") {
    await recordExtraPayment(intent, params.razorpayPaymentId, payment.amount, order.id as string);
    return { order, idempotent: true, duplicatePaymentId: params.razorpayPaymentId };
  }
  return { order, idempotent: true };
}

const SHIP_FIELDS = ["ship_name", "ship_phone", "ship_line1", "ship_city", "ship_state", "ship_pincode"] as const;

/**
 * Adds delivery/contact details to an order that was created without them,
 * then gives its shipment job another chance (it went dead for lack of an
 * address). Never overwrites a field that's already set.
 */
export async function fillMissingContact(order: Record<string, unknown>, c: PaymentContact): Promise<Record<string, unknown> | null> {
  const patch: Record<string, unknown> = {};
  const a = c.shipAddress;
  if (a && SHIP_FIELDS.some((k) => !order[k])) {
    const values: Record<string, unknown> = {
      ship_name: a.name, ship_phone: a.phone, ship_line1: a.line1, ship_line2: a.line2 || null,
      ship_city: a.city, ship_state: a.state, ship_pincode: a.pincode, ship_country: a.country || "India",
    };
    for (const [k, v] of Object.entries(values)) if (!order[k] && v) patch[k] = v;
  }
  if (!order.phone && c.phone) patch.phone = c.phone;
  if (!order.full_name && c.fullName) patch.full_name = c.fullName;
  if (!order.email && c.email) patch.email = c.email;
  if (!order.shipping_address && c.shippingAddress) patch.shipping_address = c.shippingAddress;
  if (!Object.keys(patch).length) return null;

  const { data, error } = await supabaseAdmin.from("orders").update(patch).eq("id", order.id as string).select("*, items:order_items(*)").maybeSingle();
  if (error) {
    console.warn(`Order ${String(order.id)}: contact details not added:`, error.message);
    return null;
  }
  // Revive a create job that died for lack of an address; queue one if none.
  await supabaseAdmin
    .from("shipment_jobs")
    .update({ state: "queued", attempts: 0, last_error: null, next_run_at: new Date().toISOString(), locked_at: null })
    .eq("order_id", order.id as string)
    .eq("kind", "create")
    .eq("state", "dead");
  await enqueueCreateShipmentJob(order.id as string);
  return (data as Record<string, unknown> | null) ?? null;
}

/** Waits briefly for a concurrent caller to finish creating the order. */
async function waitForOrder(razorpayOrderId: string): Promise<PaymentIntentRow | null> {
  const deadline = Date.now() + CONCURRENT_WAIT_MS;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 250));
    const fresh = await loadIntent(razorpayOrderId);
    if (fresh?.order_id) return fresh;
    if (fresh && fresh.status !== "processing") return null; // the other caller gave up
  }
  return null;
}

async function claimIntent(intent: PaymentIntentRow): Promise<boolean> {
  const now = new Date().toISOString();
  const { data } = await supabaseAdmin
    .from("payment_intents")
    .update({ status: "processing", updated_at: now })
    .eq("id", intent.id)
    .in("status", CLAIMABLE)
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

async function markIntent(intentId: string, status: IntentStatus, lastError: string, fromStatuses: IntentStatus[]): Promise<void> {
  await supabaseAdmin
    .from("payment_intents")
    .update({ status, last_error: lastError, updated_at: new Date().toISOString() })
    .eq("id", intentId)
    .in("status", fromStatuses);
}

async function recordExtraPayment(intent: PaymentIntentRow, paymentId: string, amountPaise: number, orderId: string): Promise<void> {
  const fresh = (await loadIntent(intent.razorpay_order_id)) ?? intent;
  const extras = new Set(fresh.extra_payment_ids ?? []);
  if (extras.has(paymentId)) return;
  extras.add(paymentId);
  await supabaseAdmin
    .from("payment_intents")
    .update({ extra_payment_ids: [...extras], updated_at: new Date().toISOString() })
    .eq("id", intent.id);
  await recordPaymentAnomaly({
    kind: "extra_payment",
    razorpayOrderId: intent.razorpay_order_id,
    razorpayPaymentId: paymentId,
    amountPaise,
    orderId,
    detail: "A second captured payment for an order that was already paid — needs a refund decision.",
  });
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
 *
 * Fair: each pass takes the intents checked least recently (last_checked_at),
 * so a backlog of abandoned checkouts can't starve newer ones. Bounded by a
 * time budget so it never eats the cron's time.
 */
export async function reconcilePendingPayments(
  limit = 40,
  budgetMs = 20_000,
): Promise<{ checked: number; confirmed: number; expired: number; skipped: number }> {
  const started = Date.now();
  const youngest = new Date(Date.now() - 10 * 60_000).toISOString();
  // Expired intents stay eligible for a week (a late capture is still money).
  const oldest = new Date(Date.now() - 7 * 24 * 3_600_000).toISOString();
  const { data, error } = await supabaseAdmin
    .from("payment_intents")
    .select("*")
    .in("status", ["created", "processing", "failed", "expired"])
    .is("order_id", null)
    .lt("created_at", youngest)
    .gt("created_at", oldest)
    .order("last_checked_at", { ascending: true, nullsFirst: true })
    .limit(limit);
  if (error) {
    if (isMissingTableError(error)) return { checked: 0, confirmed: 0, expired: 0, skipped: 0 };
    throw new ApiError(500, error.message);
  }

  let checked = 0;
  let confirmed = 0;
  let expired = 0;
  let skipped = 0;
  for (const intent of (data ?? []) as PaymentIntentRow[]) {
    if (Date.now() - started >= budgetMs) {
      skipped++;
      continue;
    }
    // Rotate even if the check below fails, so one bad intent can't block the queue.
    await supabaseAdmin.from("payment_intents").update({ last_checked_at: new Date().toISOString() }).eq("id", intent.id);
    checked++;
    try {
      const payments = await fetchRazorpayOrderPayments(intent.razorpay_order_id);
      const captured = payments.find((p) => p.status === "captured");
      if (captured) {
        await confirmRazorpayPayment({ razorpayOrderId: intent.razorpay_order_id, razorpayPaymentId: captured.id, source: "reconcile" });
        confirmed++;
      } else if (intent.status !== "expired" && Date.now() - new Date(intent.created_at).getTime() > 24 * 3_600_000) {
        await markIntent(intent.id, "expired", "No captured payment within 24h.", ["created", "failed"]);
        expired++;
      }
    } catch (err) {
      console.warn(`Reconcile: intent ${intent.id} not settled:`, err instanceof Error ? err.message : err);
    }
  }
  return { checked, confirmed, expired, skipped };
}
