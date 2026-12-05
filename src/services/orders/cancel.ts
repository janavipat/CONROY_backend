import { supabaseAdmin } from "../../lib/supabase.js";
import { ApiError } from "../../middleware/errors.js";
import { CANCELLABLE_STATUSES } from "../../validators/schemas.js";
import { stopShipmentsForOrder, markShipmentsCancelled, clearCancelRequests } from "../../lib/shipping/stopShipments.js";
import { retireCreateJob } from "../shipping/jobs.js";
import { notifyOrderEvent } from "../../lib/orderNotifications.js";
import { releaseOrderStock } from "../../lib/inventory.js";

/**
 * Cancels an order — one flow for the customer (PATCH /orders/:id/cancel) and
 * the admin (POST /admin/orders/:id/cancel), so the two can never drift:
 *
 *   1. load the order; check ownership (customer) and that it is cancellable
 *      — shipped/delivered orders are NOT cancelled here: that is a return;
 *   2. stop it at the courier FIRST — the one on each shipment row, Delhivery
 *      or Shiprocket (stopShipmentsForOrder → cancelBooking;
 *      read status → cancel → read back to confirm). A refusal or an
 *      unconfirmed cancel changes nothing locally (409 / 503);
 *   3. only then mark the order cancelled — conditionally, so of two
 *      concurrent or duplicate cancellations exactly one writes (the other: 409);
 *   4. retire the queued courier create job, record the shipments as
 *      cancelled, release the stock EXACTLY once, notify.
 */
export interface CancelOrderParams {
  orderId: string;
  by: "customer" | "admin";
  reason: string;
  /** Customer cancellations: the signed-in customer's phone (session-bound). */
  requesterPhone?: string | null;
}

export async function cancelOrderFlow(p: CancelOrderParams): Promise<Record<string, unknown>> {
  const id = p.orderId;
  const { data: order, error } = await supabaseAdmin.from("orders").select("*, items:order_items(*)").eq("id", id).maybeSingle();
  if (error) throw new ApiError(500, error.message);
  if (!order || (p.by === "customer" && order.deleted_at)) throw new ApiError(404, "Order not found.");

  if (p.by === "customer") {
    if (!p.requesterPhone || order.phone !== p.requesterPhone) {
      throw new ApiError(403, "You can only cancel your own orders.");
    }
  }

  const fulfillment = (order.fulfillment_status as string) ?? "Pending";
  if (fulfillment === "Cancelled" || order.status === "cancelled") {
    throw new ApiError(409, "This order is already cancelled.");
  }
  if (!CANCELLABLE_STATUSES.includes(fulfillment as (typeof CANCELLABLE_STATUSES)[number])) {
    throw new ApiError(409, "This order has already shipped and can no longer be cancelled — please request a return once it arrives.");
  }

  // 2. The courier first. Nothing local changes unless the courier confirms.
  const stop = await stopShipmentsForOrder(id);
  if (stop.blocked) throw new ApiError(stop.blocked.status, stop.blocked.message);

  const isCod = order.status === "cod_pending";
  const refundStatus = isCod ? "None" : "Initiated";
  const patch = {
    fulfillment_status: "Cancelled",
    status: "cancelled",
    cancel_reason: p.reason,
    cancelled_at: new Date().toISOString(),
    cancelled_by: p.by,
    refund_status: refundStatus,
  };

  // 3. Conditional on "not cancelled yet" — one writer only.
  let updated: Record<string, unknown> | null = null;
  let uErr: { message: string } | null = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const result = await supabaseAdmin
      .from("orders")
      .update(patch)
      .eq("id", id)
      .neq("status", "cancelled")
      .select("*, items:order_items(*)")
      .maybeSingle();
    updated = (result.data as Record<string, unknown> | null) ?? null;
    uErr = result.error;
    if (!uErr) break;
    console.warn(`Order cancel write attempt ${attempt} failed for ${id}: ${uErr.message}`);
  }
  if (!uErr && !updated) throw new ApiError(409, "This order is already cancelled.");

  if (uErr) {
    // The order stays live: withdraw "cancel when booked" flags.
    await clearCancelRequests(stop.pending);
    console.error("Order cancellation failed:", uErr.message);
    if (stop.stopped.length) {
      console.error(`RECONCILE REQUIRED: order ${id} has shipments cancelled at the courier but was not marked cancelled.`);
      await supabaseAdmin
        .from("shipment_jobs")
        .upsert({ order_id: id, kind: "reconcile", state: "queued", last_error: uErr.message }, { onConflict: "order_id,kind" });
      throw new ApiError(500, "The shipment was stopped but the order couldn't be marked cancelled. Our team has been notified — please contact support.");
    }
    throw new ApiError(500, "Unable to cancel the order. Please try again.");
  }

  // 4. Follow-through.
  await retireCreateJob(id, `Order cancelled by the ${p.by} before it shipped.`);
  await markShipmentsCancelled(stop.stopped);
  await releaseOrderStock(id);
  void notifyOrderEvent("order_cancelled", id);
  if (refundStatus === "Initiated") void notifyOrderEvent("refund_initiated", id);

  return updated!;
}
