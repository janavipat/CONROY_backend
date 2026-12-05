import type { Request, Response } from "express";
import { supabaseAdmin } from "../lib/supabase.js";
import { ApiError } from "../middleware/errors.js";
import { cancelOrderSchema } from "../validators/schemas.js";
import { createOrderSchema } from "../validators/schemas.js";
import { placeCodOrder } from "../services/orders/checkout.js";
import { cancelOrderFlow } from "../services/orders/cancel.js";
import { softDeleteReady } from "../lib/softDelete.js";
import { ownsRecord } from "../middleware/customerAuth.js";
import { customerShipmentsFor, customerShipmentWithEvents } from "../services/shipping/customerView.js";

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
  const key = req.get("Idempotency-Key") ?? undefined;
  const { order, replayed } = await placeCodOrder(input, key);
  // 201 for a new order; 200 when this repeated an earlier submit (same order).
  res.status(replayed ? 200 : 201).json({
    ok: true,
    message: replayed ? "This order was already placed." : "Order placed successfully.",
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

  // Each order with its shipment summary (courier, AWB, tracking link) once
  // the parcel has an AWB; null before that.
  const rows = (data ?? []) as Record<string, unknown>[];
  const shipments = await customerShipmentsFor(rows.map((o) => o.id as string));
  const withShipment = rows.map((o) => ({ ...o, shipment: shipments.get(o.id as string) ?? null }));
  res.json({ ok: true, count: withShipment.length, data: withShipment });
}

/**
 * PATCH /api/orders/:id/cancel — the signed-in customer cancels their order
 * (services/orders/cancel.ts: Shiprocket first, then the order, stock once).
 */
export async function cancelOrder(req: Request, res: Response) {
  const input = cancelOrderSchema.parse(req.body);
  const reason = input.customReason?.trim() ? `${input.reason}: ${input.customReason.trim()}` : input.reason;
  const order = await cancelOrderFlow({
    orderId: req.params.id,
    by: "customer",
    reason,
    // The session's phone (requireCustomer binds body.phone to it).
    requesterPhone: req.customerPhone ?? input.phone,
  });
  res.json({ success: true, ok: true, message: "Order cancelled.", order });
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

  res.json({ ok: true, data: { ...data, shipment: await customerShipmentWithEvents(id) } });
}
