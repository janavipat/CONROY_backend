import type { CreateShipmentResult, ShipmentRef, ShippingError, StructuredCancelResult } from "../../provider.js";
import { bookingBlockedReason, call, classifyStatus, describe, isError, orderCreateBlockedReason, PERMANENT, trackingUrl } from "./common.js";
import type { ShiprocketOrderPayload } from "./payload.js";

/** Shiprocket order operations: create, details, lookup, cancel. */

export interface CreatedOrder {
  ok: boolean;
  providerOrderId?: string;
  providerShipmentId?: string;
  /** The order already existed (created by an attempt whose reply was lost). */
  adopted?: CreateShipmentResult;
  raw: unknown;
  error?: ShippingError;
}

/**
 * POST /v1/external/orders/create/adhoc. Creating the order does NOT assign
 * an AWB, book pickup or produce a label — those are separate calls.
 */
export async function createOrder(payload: ShiprocketOrderPayload): Promise<CreatedOrder> {
  const blocked = orderCreateBlockedReason();
  if (blocked) return { ok: false, raw: null, error: PERMANENT(blocked, "BOOKING_DISABLED") };
  const res = await call<{ order_id?: number; shipment_id?: number; status_code?: number }>({
    method: "POST",
    path: "/v1/external/orders/create/adhoc",
    body: payload,
  });
  if (isError(res)) return { ok: false, raw: null, error: res.error };
  if (res.status === 422 && /already exist/i.test(describe(res.body))) {
    // Docs: a reused order_id "does not change or affect the existing order".
    // Created by an attempt whose reply we never saw: adopt it.
    const existing = await findExisting(payload.order_id);
    if (!existing) return { ok: false, raw: res.body, error: { message: "Shiprocket reports the order exists but it could not be found yet.", classification: "transient" } };
    return { ok: true, providerOrderId: existing.providerOrderId, providerShipmentId: existing.providerShipmentId, adopted: existing, raw: res.body };
  }
  if (res.status !== 200 || !res.body?.order_id || !res.body?.shipment_id) {
    return { ok: false, raw: res.body, error: classifyStatus(res.status, res.body) };
  }
  return { ok: true, providerOrderId: String(res.body.order_id), providerShipmentId: String(res.body.shipment_id), raw: res.body };
}

/** GET /v1/external/orders/show/{id} — one Shiprocket order (read-only). */
export async function getOrder(providerOrderId: string): Promise<{ ok: boolean; data?: Record<string, unknown>; error?: ShippingError }> {
  const res = await call<{ data?: Record<string, unknown> }>({ method: "GET", path: `/v1/external/orders/show/${encodeURIComponent(providerOrderId)}` });
  if (isError(res)) return { ok: false, error: res.error };
  if (res.status !== 200 || !res.body?.data) return { ok: false, error: classifyStatus(res.status, res.body) };
  return { ok: true, data: res.body.data };
}

/**
 * GET /v1/external/orders?search= — finds the live Shiprocket order created
 * for one CONROY order id, so a retry resumes it instead of booking twice.
 */
export async function findExisting(externalRef: string): Promise<CreateShipmentResult | null> {
  const res = await call<{ data?: { id: number; channel_order_id: string; status: string; shipments?: { id: number; awb?: string; courier?: string }[] }[] }>({
    method: "GET",
    path: "/v1/external/orders",
    query: { search: externalRef },
  });
  if (isError(res) || res.status !== 200) return null;
  const order = res.body?.data?.find((o) => o.channel_order_id === externalRef && !/cancel/i.test(o.status));
  if (!order) return null;
  const s = order.shipments?.[0];
  return {
    ok: true,
    refNo: externalRef,
    providerOrderId: String(order.id),
    providerShipmentId: s ? String(s.id) : undefined,
    waybill: s?.awb || undefined,
    courierName: s?.courier || undefined,
    trackingUrl: s?.awb ? trackingUrl(s.awb) : undefined,
    stage: s?.awb ? "awb_assigned" : "order_created",
    raw: order,
  };
}

function cancelOutcomeFrom(status: number, body: unknown): StructuredCancelResult {
  const message = describe(body);
  if (status === 200 || status === 202 || status === 204) return { outcome: "cancelled", message, raw: body };
  if (status === 404 || /not found/i.test(message)) return { outcome: "not_found", message, raw: body };
  if (/picked|shipped|transit|out for delivery|cannot be cancel/i.test(message)) return { outcome: "in_transit", message, raw: body };
  return { outcome: "failed", message: message || `HTTP ${status}`, raw: body };
}

/**
 * Cancels a booking: POST /v1/external/orders/cancel when the Shiprocket order
 * id is known (cancels its shipment too, before pickup), otherwise
 * POST /v1/external/orders/cancel/shipment/awbs, which the docs describe as
 * asynchronous ("cancellation is in progress").
 */
export async function cancelBooking(ref: ShipmentRef & { booked: boolean }): Promise<StructuredCancelResult> {
  if (!ref.providerOrderId && !ref.waybill) return { outcome: "not_found", raw: null };
  const blocked = bookingBlockedReason();
  if (blocked) return { outcome: "failed", message: blocked, raw: null };

  if (ref.providerOrderId) {
    const res = await call({ method: "POST", path: "/v1/external/orders/cancel", body: { ids: [Number(ref.providerOrderId)] } });
    if (isError(res)) return { outcome: "failed", message: res.error.message, raw: null };
    return cancelOutcomeFrom(res.status, res.body);
  }
  const res = await call({ method: "POST", path: "/v1/external/orders/cancel/shipment/awbs", body: { awbs: [ref.waybill] } });
  if (isError(res)) return { outcome: "failed", message: res.error.message, raw: null };
  const outcome = cancelOutcomeFrom(res.status, res.body);
  return outcome.outcome === "cancelled" ? { ...outcome, outcome: "cancel_requested" } : outcome;
}
