import type { Request, Response } from "express";
import { supabaseAdmin } from "../lib/supabase.js";
import { ApiError } from "../middleware/errors.js";
import { cancelOrderSchema, CANCELLABLE_STATUSES } from "../validators/schemas.js";
import { createOrderSchema } from "../validators/schemas.js";
import { resolveCart, persistOrder } from "../lib/pricing.js";
import { computeDiscount } from "../lib/offers.js";
import { stopShipmentsForOrder, markShipmentsCancelled, clearCancelRequests } from "../lib/shipping/stopShipments.js";
import { retireCreateJob } from "../services/shipping/jobs.js";
import { softDeleteReady } from "../lib/softDelete.js";
import { notifyOrderEvent } from "../lib/orderNotifications.js";
import { env } from "../config/env.js";
import { ownsRecord } from "../middleware/customerAuth.js";

/**
 * POST /api/orders — creates a Cash on Delivery order; prices are resolved
 * server-side.
 *
 * Online orders are created ONLY from a verified Razorpay payment
 * (/api/payments/razorpay/verify, its webhook, or reconciliation). This
 * endpoint used to record any non-COD order as "paid" with no payment at all,
 * which the courier then shipped as prepaid. "online" is now refused, except
 * in an explicitly enabled local demo (PAYMENTS_ALLOW_DEMO_CHECKOUT, which is
 * forbidden in production) — and even then the order carries no payment
 * reference, so the shipping gate will not ship it.
 */
export async function createOrder(req: Request, res: Response) {
  const input = createOrderSchema.parse(req.body);
  if (input.paymentMethod !== "cod" && !env.demoCheckoutAllowed) {
    throw new ApiError(400, "Online orders must be paid through checkout. Please try again or choose Cash on Delivery.");
  }

  const cart = await resolveCart(input.items);
  // Re-apply the active offer server-side (never trust a client-sent discount).
  const offer = await computeDiscount(cart.lineItems, cart.subtotal, input.code);

  const order = await persistOrder({
    email: input.email,
    fullName: input.fullName,
    phone: input.phone,
    shippingAddress: input.shippingAddress,
    shipAddress: input.shipAddress,
    // COD orders await collection on delivery; online orders are paid.
    status: input.paymentMethod === "cod" ? "cod_pending" : "paid",
    cart,
    discount: offer.discount,
    offerCode: offer.code,
  });

  res.status(201).json({
    ok: true,
    message: "Order placed successfully.",
    data: order,
  });
}

/** GET /api/orders?phone=+91… — a signed-in user's order history. */
export async function listOrdersByPhone(req: Request, res: Response) {
  const phone = String(req.query.phone ?? "").trim();
  if (!phone) throw new ApiError(400, "A phone query parameter is required.");

  let query = supabaseAdmin
    .from("orders")
    .select("*, items:order_items(*)")
    .eq("phone", phone)
    .order("created_at", { ascending: false });
  // An order an admin has deleted is gone as far as the shopper is concerned —
  // the same as when deleting removed the row outright.
  if (await softDeleteReady()) query = query.is("deleted_at", null);

  const { data, error } = await query;
  if (error) throw new ApiError(500, error.message);

  res.json({ ok: true, count: data?.length ?? 0, data: data ?? [] });
}

/**
 * PATCH /api/orders/:id/cancel — customer cancels an eligible order.
 *
 * Validates that the order exists, belongs to the requester, is still in a
 * cancellable state and isn't already cancelled. On success it records the
 * reason, restores the reserved stock and sets the refund state: COD orders
 * collected nothing so there is nothing to refund, online payments enter the
 * refund workflow.
 */
export async function cancelOrder(req: Request, res: Response) {
  const { id } = req.params;
  const input = cancelOrderSchema.parse(req.body);

  const { data: order, error } = await supabaseAdmin
    .from("orders")
    .select("*, items:order_items(*)")
    .eq("id", id)
    .maybeSingle();
  if (error) throw new ApiError(500, error.message);
  if (!order) throw new ApiError(404, "Order not found.");

  // Ownership — same phone-based model as the order-history endpoint.
  if (order.phone !== input.phone) {
    throw new ApiError(403, "You can only cancel your own orders.");
  }

  const fulfillment = (order.fulfillment_status as string) ?? "Pending";
  if (fulfillment === "Cancelled" || order.status === "cancelled") {
    throw new ApiError(409, "This order is already cancelled.");
  }
  if (!CANCELLABLE_STATUSES.includes(fulfillment as (typeof CANCELLABLE_STATUSES)[number])) {
    throw new ApiError(409, "This order can no longer be cancelled.");
  }

  /*
   * A manifested order already has a waybill, so the courier is expecting to
   * collect it. Cancel that first: if the order were marked cancelled while
   * the shipment stayed live, the courier would still pick the parcel up and the
   * customer would receive an order they had cancelled.
   *
   * This runs before the order is touched, so a refusal leaves the order
   * exactly as it was and the customer can retry. The courier layer classifies its
   * failures — a permanent one (the parcel has already been collected) is a
   * genuine 409, while an unreachable API is a temporary 503 rather than a
   * business rule.
   */
  const stop = await stopShipmentsForOrder(id);
  if (stop.blocked) throw new ApiError(stop.blocked.status, stop.blocked.message);
  const stoppedShipments = stop.stopped;

  // COD collects on delivery, so nothing was ever charged.
  const isCod = order.status === "cod_pending";
  const refundStatus = isCod ? "None" : "Initiated";

  const reason = input.customReason?.trim()
    ? `${input.reason}: ${input.customReason.trim()}`
    : input.reason;

  /*
   * The courier has now stopped the parcel, so the order MUST end up cancelled;
   * leaving it active is the one outcome that strands a customer with a
   * cancelled shipment against a live order. A transient write failure is
   * retried once before anything is reported as broken.
   */
  const patch = {
    fulfillment_status: "Cancelled",
    // Keep the payment state in step so revenue/analytics exclude it.
    status: "cancelled",
    cancel_reason: reason,
    cancelled_at: new Date().toISOString(),
    cancelled_by: "customer",
    refund_status: refundStatus,
  };

  let updated: unknown = null;
  let uErr: { message: string } | null = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const result = await supabaseAdmin
      .from("orders")
      .update(patch)
      .eq("id", id)
      .select("*, items:order_items(*)")
      .single();
    updated = result.data;
    uErr = result.error;
    if (!uErr) break;
    console.warn(`Order cancel write attempt ${attempt} failed for ${id}: ${uErr.message}`);
  }

  if (uErr) {
    // The order stays live: withdraw any "cancel when booked" flags so a
    // booking finishing now isn't cancelled at the courier.
    await clearCancelRequests(stop.pending);
    // Never leak Postgres/PostgREST internals to a shopper — log the real
    // cause (e.g. "column ... does not exist" when cancel-order.sql hasn't
    // been run yet) and return the customer-facing message.
    console.error("Order cancellation failed:", uErr.message);

    if (stoppedShipments.length) {
      // The parcel is stopped but the order is still live. Record it so the
      // mismatch is visible and recoverable instead of silently persisting.
      console.error(
        `RECONCILE REQUIRED: order ${id} has shipments cancelled at the courier but was not marked cancelled.`,
      );
      await supabaseAdmin
        .from("shipment_jobs")
        .upsert({ order_id: id, kind: "reconcile", state: "queued", last_error: uErr.message }, {
          onConflict: "order_id,kind",
        });
      throw new ApiError(
        500,
        "Your shipment was stopped but we couldn't finish cancelling the order. Our team has been notified — please contact support before reordering.",
      );
    }

    throw new ApiError(500, "Unable to cancel your order. Please try again.");
  }

  /*
   * A create job queued at checkout outlives the order's state, so one still
   * pending here would manifest the order after it was cancelled. Retiring it
   * is what keeps the queue, the order and the courier telling the same story.
   */
  await retireCreateJob(id, "Order cancelled by the customer before it shipped.");

  // Only once the order is safely cancelled. A failure here is cosmetic: the
  // customer-visible state is already correct.
  await markShipmentsCancelled(stoppedShipments);

  await restoreInventory((order.items as OrderItemRow[]) ?? []);

  /*
   * Confirm the cancellation on WhatsApp, and — for a prepaid order, where
   * money actually left the customer's account — follow it with the refund
   * notice. COD collected nothing, so refundStatus is "None" and no refund
   * message is sent.
   *
   * Neither is awaited: the cancellation is committed, the courier is stopped,
   * and the shopper's response must not wait on Meta. The id is passed rather
   * than `updated` (typed unknown by the retry loop above) so the notifier
   * reads the row it needs itself.
   */
  void notifyOrderEvent("order_cancelled", id);
  if (refundStatus === "Initiated") {
    void notifyOrderEvent("refund_initiated", id);
  }

  res.json({ success: true, ok: true, message: "Order cancelled.", order: updated });
}

interface OrderItemRow {
  product_handle: string;
  quantity: number;
}

/**
 * Returns the cancelled units to stock. Best-effort: a stock column that hasn't
 * been migrated yet must never fail an otherwise-valid cancellation.
 */
async function restoreInventory(items: OrderItemRow[]): Promise<void> {
  for (const item of items) {
    const { data: product, error } = await supabaseAdmin
      .from("products")
      .select("stock")
      .eq("handle", item.product_handle)
      .maybeSingle();
    if (error || !product) continue;

    const restored = ((product.stock as number) ?? 0) + (item.quantity ?? 0);
    const { error: sErr } = await supabaseAdmin
      .from("products")
      .update({ stock: restored })
      .eq("handle", item.product_handle);
    if (sErr) console.warn("Stock not restored for", item.product_handle, sErr.message);
  }
}

/** GET /api/orders/:id */
export async function getOrder(req: Request, res: Response) {
  const { id } = req.params;
  const { data, error } = await supabaseAdmin
    .from("orders")
    .select("*, items:order_items(*)")
    .eq("id", id)
    .maybeSingle();

  if (error) throw new ApiError(500, error.message);
  if (!data) throw new ApiError(404, `Order not found: ${id}`);
  // Someone else's order is indistinguishable from a missing one.
  if (!ownsRecord(req, data.phone as string | null)) throw new ApiError(404, `Order not found: ${id}`);
  // Deleted orders are invisible to the shopper, not merely hidden from lists.
  if ((await softDeleteReady()) && data.deleted_at) {
    throw new ApiError(404, `Order not found: ${id}`);
  }

  res.json({ ok: true, data });
}
