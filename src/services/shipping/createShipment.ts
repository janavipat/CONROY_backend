import { supabaseAdmin } from "../../lib/supabase.js";
import { ApiError } from "../../middleware/errors.js";
import type { CreateShipmentResult, ProviderName, ShipAddress, ShippingProvider } from "../../lib/shipping/provider.js";
import { defaultProviderName, getProvider, isProviderName } from "../../lib/shipping/registry.js";
import { buildPackage, deriveSku } from "../../lib/shipping/package.js";
import { isMissingColumnError, writeWithOptionalColumns } from "../../lib/dbCompat.js";
import { notifyOrderEvent } from "../../lib/orderNotifications.js";
import { env } from "../../config/env.js";

const REQUIRED_ADDRESS_FIELDS = ["ship_name", "ship_phone", "ship_line1", "ship_city", "ship_state", "ship_pincode"] as const;

/** Columns added by shipping-v2.sql. Writes drop them if it isn't applied yet. */
export const SHIPMENT_V2_COLUMNS = [
  "provider_order_id",
  "provider_shipment_id",
  "courier_name",
  "courier_id",
  "tracking_url",
  "stage",
  "booking_started_at",
  "cancel_requested_at",
  "cancelled_at",
  "last_error",
  "pickup_scheduled_at",
] as const;

/** A booking claim older than this is presumed abandoned (process killed). */
const BOOKING_STALE_MS = 5 * 60_000;

/** Fulfilment states from which booking may move an order to Manifested. */
const PRE_MANIFEST = ["Pending", "Confirmed", "Processing", "Packed"];

export interface CreateShipmentOutcome {
  ok: boolean;
  message: string;
  alreadyShipped?: boolean;
  waybill?: string;
  provider?: ProviderName;
  /** Set only when !ok — tells the job worker whether to retry or go dead. */
  classification?: "transient" | "permanent";
}

interface ShipmentRow {
  id: string;
  provider?: string | null;
  waybill?: string | null;
  status?: string | null;
  stage?: string | null;
  booking_started_at?: string | null;
  cancel_requested_at?: string | null;
  provider_order_id?: string | null;
  provider_shipment_id?: string | null;
  create_response?: unknown;
}

const label = (p: ProviderName) => (p === "delhivery" ? "Delhivery" : "Shiprocket");

async function updateShipment(id: string, patch: Record<string, unknown>): Promise<void> {
  const { error } = await writeWithOptionalColumns(patch, SHIPMENT_V2_COLUMNS, (row) =>
    supabaseAdmin.from("shipments").update(row).eq("id", id),
  );
  if (error) console.error(`Shipment ${id} update failed:`, error.message);
}

/**
 * Payment gate: the courier only ever receives orders whose payment state is
 * established. COD is confirmed at checkout; "paid" must carry the Razorpay
 * payment id written by the verified-payment path. A "paid" order without one
 * (the old unverified POST /orders path, or demo mode) is never shipped.
 */
export function paymentGate(order: Record<string, unknown>): string | null {
  if (order.status === "cod_pending") return null;
  if (order.status === "paid" && order.razorpay_payment_id) return null;
  if (order.status === "paid") return "Order is marked paid but has no verified Razorpay payment — not shipped. Verify the payment first.";
  return `Order payment state "${String(order.status)}" is not shippable.`;
}

/**
 * PostgREST filter for "this row may be claimed for booking": never claimed,
 * not currently booking, or a booking claim gone stale. The timestamp is
 * double-quoted: inside an or=(...) list PostgREST treats ',', '.', ':', '('
 * and ')' as reserved, and an ISO timestamp contains ':' and '.'.
 */
export function claimableFilter(staleBeforeIso: string): string {
  return `stage.is.null,stage.neq.booking,booking_started_at.lt."${staleBeforeIso}"`;
}

/**
 * Claims the shipment row for one booking attempt so two workers (checkout's
 * immediate attempt, the cron, the admin button) can't book the same order
 * twice. Returns "legacy" when shipping-v2.sql isn't applied (no claim column).
 */
async function claimBooking(shipmentId: string, provider: ProviderName): Promise<"claimed" | "busy" | "legacy"> {
  const now = new Date();
  const staleBefore = new Date(now.getTime() - BOOKING_STALE_MS).toISOString();
  const { data, error } = await supabaseAdmin
    .from("shipments")
    .update({ stage: "booking", booking_started_at: now.toISOString(), provider })
    .eq("id", shipmentId)
    .or(claimableFilter(staleBefore))
    .select("id")
    .maybeSingle();
  if (error) {
    if (isMissingColumnError(error)) return "legacy";
    throw new ApiError(500, error.message);
  }
  return data ? "claimed" : "busy";
}

/**
 * The ONLY function allowed to create courier bookings. Admin trigger, the
 * checkout attempt and the cron worker all call this. Idempotent:
 *  1. a shipment row is inserted (or reused) BEFORE any courier call;
 *  2. the row is claimed, so concurrent attempts can't both book;
 *  3. after an earlier attempt, the courier is asked whether it already has a
 *     booking for this order (a timed-out create may have succeeded) and the
 *     booking resumes from recorded progress instead of starting over;
 *  4. after booking, the order is re-read: if it was cancelled meanwhile, the
 *     courier booking is cancelled immediately and the order is left alone.
 */
export async function createShipmentForOrder(
  orderId: string,
  opts: { provider?: ProviderName } = {},
): Promise<CreateShipmentOutcome> {
  const { data: order, error: oErr } = await supabaseAdmin
    .from("orders")
    .select("*, items:order_items(*)")
    .eq("id", orderId)
    .maybeSingle();
  if (oErr) throw new ApiError(500, oErr.message);
  if (!order) throw new ApiError(404, "Order not found.");

  /*
   * A cancelled order must never be handed to the courier. The create job is
   * queued at checkout and survives independently of the order.
   */
  if (order.status === "cancelled" || order.fulfillment_status === "Cancelled") {
    return { ok: false, classification: "permanent", message: "Order is cancelled — no shipment was created." };
  }
  if (order.deleted_at) {
    return { ok: false, classification: "permanent", message: "Order is deleted — no shipment was created." };
  }

  const unpaid = paymentGate(order);
  if (unpaid) return { ok: false, classification: "permanent", message: unpaid };

  const missing = REQUIRED_ADDRESS_FIELDS.filter((k) => !order[k]);
  if (missing.length) {
    return {
      ok: false,
      classification: "permanent",
      message: `Missing structured address field(s): ${missing.join(", ")}. This order predates the address migration or was placed before it — edit the order with the customer's full address first.`,
    };
  }

  // Idempotency layer 1 (DB): a shipment row already exists for this order.
  const { data: existing } = await supabaseAdmin.from("shipments").select("*").eq("order_id", orderId).maybeSingle();
  if (existing?.waybill) {
    return {
      ok: true,
      message: `Already shipped — waybill ${existing.waybill}.`,
      alreadyShipped: true,
      waybill: existing.waybill as string,
      provider: isProviderName(existing.provider) ? existing.provider : "delhivery",
    };
  }

  /*
   * The courier is fixed by the row once it exists. The only exception is an
   * explicit admin choice for a row that never reached any courier (no AWB,
   * no courier order id) — e.g. moving a failed Delhivery attempt to
   * Shiprocket during the pilot. The default is consulted for new rows only.
   */
  const rowProvider: ProviderName | undefined = existing
    ? isProviderName(existing.provider)
      ? existing.provider
      : "delhivery"
    : undefined;
  let providerName: ProviderName = rowProvider ?? opts.provider ?? defaultProviderName();
  if (existing && opts.provider && opts.provider !== rowProvider) {
    const switched = await mayMoveToProvider(existing as ShipmentRow, orderId, opts.provider);
    if (switched.adopt) {
      // The old courier did book it after all: record that instead of re-booking.
      const prior = switched.adopt;
      return finalizeBooking(order, existing as ShipmentRow, getProvider(rowProvider ?? "delhivery"), prior, "Recovered an existing courier booking");
    }
    if (!switched.allowed) {
      return { ok: false, classification: "permanent", provider: rowProvider, message: switched.reason ?? "This shipment can't be moved to another courier." };
    }
    providerName = opts.provider;
  }

  let row = existing as ShipmentRow | null;
  if (!row) {
    const { data: inserted, error: insErr } = await supabaseAdmin
      .from("shipments")
      .insert({ order_id: orderId, ref_no: orderId, status: "pending", provider: providerName })
      .select("*")
      .single();
    if (insErr) {
      // 23505 = another concurrent request beat us to the insert.
      if (insErr.code !== "23505") throw new ApiError(500, insErr.message);
      const { data: raced } = await supabaseAdmin.from("shipments").select("*").eq("order_id", orderId).maybeSingle();
      if (raced?.waybill) {
        return { ok: true, message: `Already shipped — waybill ${raced.waybill}.`, alreadyShipped: true, waybill: raced.waybill as string };
      }
      row = raced as ShipmentRow | null;
      if (!row) throw new ApiError(500, "Shipment row vanished during creation.");
    } else {
      row = inserted as ShipmentRow;
    }
  }
  const shipmentId = row.id;
  const provider = getProvider(providerName);

  // Idempotency layer 2: one booking attempt at a time.
  const claim = await claimBooking(shipmentId, providerName);
  if (claim === "busy") {
    return { ok: false, classification: "transient", message: "A booking for this order is already in progress." };
  }
  if (claim === "legacy" && providerName !== "delhivery") {
    return { ok: false, classification: "permanent", message: "Run supabase/shipping-v2.sql before booking with Shiprocket." };
  }

  try {
    return await bookClaimed(order, row, provider, claim === "legacy");
  } catch (err) {
    // Never leave a claim behind on an unexpected error.
    await updateShipment(shipmentId, { stage: "failed", booking_started_at: null });
    throw err;
  }
}

async function bookClaimed(
  order: Record<string, unknown>,
  row: ShipmentRow,
  provider: ShippingProvider,
  legacy: boolean,
): Promise<CreateShipmentOutcome> {
  const orderId = order.id as string;
  const shipmentId = row.id;
  const name = label(provider.name);

  // Idempotency layer 3: a previous attempt may have reached the courier.
  // Any earlier attempt — including one abandoned mid-booking (a stale
  // 'booking' claim we just took over) — may have reached the courier.
  const previousAttempt = Boolean(row.status === "failed" || row.provider_order_id || row.stage);
  let resume = row.provider_order_id
    ? { providerOrderId: row.provider_order_id ?? undefined, providerShipmentId: row.provider_shipment_id ?? undefined }
    : undefined;
  if (previousAttempt) {
    const prior = await provider.findExisting(orderId).catch(() => null);
    if (prior?.waybill) return finalizeBooking(order, row, provider, prior, "Recovered an existing courier booking");
    if (prior?.providerOrderId) resume = { providerOrderId: prior.providerOrderId, providerShipmentId: prior.providerShipmentId };
  }

  const items = (order.items as { product_handle: string; title: string; size: string; price: number; quantity: number; sku?: string | null }[]) ?? [];
  if (!items.length) {
    await updateShipment(shipmentId, { status: "failed", stage: "failed", booking_started_at: null, create_response: { error: "Order has no items." } });
    return { ok: false, classification: "permanent", message: "Order has no items." };
  }

  const handles = [...new Set(items.map((i) => i.product_handle))];
  const { data: products } = await supabaseAdmin
    .from("products")
    .select("handle, weight_g, is_shippable, length_cm, width_cm, height_cm, sku")
    .in("handle", handles);
  const productByHandle = new Map((products ?? []).map((p) => [p.handle as string, p]));

  const unshippable = items.filter((i) => productByHandle.get(i.product_handle)?.is_shippable === false);
  if (unshippable.length) {
    const message = `Order contains non-shippable product(s): ${unshippable.map((i) => i.title).join(", ")}.`;
    await updateShipment(shipmentId, { status: "failed", stage: "failed", booking_started_at: null, create_response: { error: message } });
    return { ok: false, classification: "permanent", message };
  }

  const pkg = buildPackage(
    items.map((i) => {
      const p = productByHandle.get(i.product_handle);
      return {
        quantity: i.quantity,
        weightG: p?.weight_g as number | null,
        lengthCm: p?.length_cm as number | null,
        widthCm: p?.width_cm as number | null,
        heightCm: p?.height_cm as number | null,
      };
    }),
  );

  const subtotal = (order.subtotal as number) ?? 0;
  const discount = (order.discount as number) ?? 0;
  const declaredValue = subtotal - discount;
  const isCod = order.status === "cod_pending";

  const shipTo: ShipAddress = {
    name: order.ship_name as string,
    phone: order.ship_phone as string,
    line1: order.ship_line1 as string,
    line2: (order.ship_line2 as string) || undefined,
    city: order.ship_city as string,
    state: order.ship_state as string,
    pincode: order.ship_pincode as string,
    country: (order.ship_country as string) || "India",
  };

  const result = await provider.createShipment({
    orderId,
    orderDate: order.created_at as string | undefined,
    shipTo,
    email: (order.email as string) || undefined,
    paymentMode: isCod ? "cod" : "prepaid",
    codAmount: isCod ? declaredValue : undefined,
    currency: (order.currency as string) || "INR",
    items: items.map((i) => ({
      title: i.title,
      quantity: i.quantity,
      unitPrice: i.price,
      sku: i.sku || deriveSku(productByHandle.get(i.product_handle)?.sku as string | null, i.product_handle, i.size),
    })),
    declaredValue,
    subTotal: subtotal,
    discount,
    weightG: pkg.weightG,
    dimensionsCm: pkg.dimensionsCm,
    resume,
  });

  if (!result.ok) {
    await updateShipment(shipmentId, {
      status: "failed",
      declared_g: pkg.weightG,
      create_response: result.raw ?? { error: result.error?.message },
      // Keep partial progress so the retry resumes instead of re-creating.
      ...(result.providerOrderId ? { provider_order_id: result.providerOrderId, provider_shipment_id: result.providerShipmentId } : {}),
      stage: result.stage ?? "failed",
      booking_started_at: null,
      last_error: (result.error?.message ?? `${name} rejected the shipment.`).slice(0, 500),
    });
    return {
      ok: false,
      provider: provider.name,
      classification: result.error?.classification ?? "transient",
      message: result.error?.message ?? `${name} rejected the shipment.`,
    };
  }

  const fallbackNote = pkg.usedFallbackWeight
    ? ` Some items had no weight set; used a ${env.SHIPPING_FALLBACK_ITEM_WEIGHT_G}g default per unit.`
    : "";
  return finalizeBooking(order, row, provider, { ...result, raw: result.raw }, "Shipment created", pkg.weightG, fallbackNote, legacy);
}

/** Records a successful booking, then guards against a cancellation that landed meanwhile. */
async function finalizeBooking(
  order: Record<string, unknown>,
  row: ShipmentRow,
  provider: ShippingProvider,
  result: CreateShipmentResult,
  verb: string,
  declaredG?: number,
  note = "",
  legacy = false,
): Promise<CreateShipmentOutcome> {
  const orderId = order.id as string;
  const waybill = result.waybill!;

  await updateShipment(row.id, {
    waybill,
    status: result.status || "Manifested",
    ...(declaredG ? { declared_g: declaredG } : {}),
    create_response: result.raw,
    provider_order_id: result.providerOrderId ?? null,
    provider_shipment_id: result.providerShipmentId ?? null,
    courier_name: result.courierName ?? (provider.name === "delhivery" ? "Delhivery" : null),
    courier_id: result.courierId ?? null,
    tracking_url: result.trackingUrl ?? provider.trackingUrl(waybill) ?? null,
    ...(result.labelUrl ? { label_url: result.labelUrl } : {}),
    stage: result.stage ?? "booked",
    booking_started_at: null,
    last_error: null,
  });

  // Idempotency layer 4: was the order cancelled while we were booking?
  const { data: now } = await supabaseAdmin
    .from("orders")
    .select("status, fulfillment_status, deleted_at")
    .eq("id", orderId)
    .maybeSingle();
  let cancelRequested = false;
  if (!legacy) {
    const { data: s } = await supabaseAdmin.from("shipments").select("cancel_requested_at").eq("id", row.id).maybeSingle();
    cancelRequested = Boolean(s?.cancel_requested_at);
  }
  if (now?.status === "cancelled" || now?.fulfillment_status === "Cancelled" || now?.deleted_at || cancelRequested) {
    const cancel = await provider.cancelBooking({
      waybill,
      providerOrderId: result.providerOrderId,
      providerShipmentId: result.providerShipmentId,
      externalRef: orderId,
      booked: true,
    });
    if (cancel.outcome === "cancelled" || cancel.outcome === "cancel_requested" || cancel.outcome === "not_found") {
      await updateShipment(row.id, {
        status: cancel.outcome === "cancel_requested" ? "Cancellation Requested" : "Cancelled",
        stage: "cancelled",
        cancelled_at: new Date().toISOString(),
      });
      return {
        ok: false,
        classification: "permanent",
        provider: provider.name,
        message: `The order was cancelled while it was being booked; the ${label(provider.name)} booking (${waybill}) was cancelled.`,
      };
    }
    console.error(`RECONCILE REQUIRED: order ${orderId} cancelled during booking but ${provider.name} AWB ${waybill} could not be cancelled (${cancel.outcome}: ${cancel.message ?? ""}).`);
    await updateShipment(row.id, { stage: "cancel_failed" });
    return {
      ok: false,
      classification: "permanent",
      provider: provider.name,
      message: `The order was cancelled during booking and the courier booking ${waybill} could not be cancelled automatically — cancel it in the ${label(provider.name)} panel.`,
    };
  }

  // First transition after booking — only forward from a pre-manifest state,
  // so it can never overwrite a cancellation or a later courier status.
  const { error: orderUpdateErr } = await supabaseAdmin
    .from("orders")
    .update({ fulfillment_status: "Manifested" })
    .eq("id", orderId)
    .in("fulfillment_status", PRE_MANIFEST);
  if (orderUpdateErr) {
    console.error(`Order ${orderId} shipped (waybill ${waybill}) but fulfillment_status update failed:`, orderUpdateErr.message);
  }

  // The customer's "it's on the way" message, with the tracking number. The
  // once-per-order guard means the later Shipped scan won't repeat it.
  void notifyOrderEvent("order_shipped", orderId, { waybill });

  return {
    ok: true,
    waybill,
    provider: provider.name,
    message: `${verb} — waybill ${waybill}.${note}`,
  };
}

/**
 * May an existing shipment row move to another courier (admin choice)?
 * Only a row that never reached any courier: no AWB, no courier order id, not
 * mid-booking — and, for Delhivery (whose create returns the AWB in one call,
 * so a timed-out create may have succeeded), only after asking Delhivery that
 * it really has no booking for this order.
 */
async function mayMoveToProvider(
  row: ShipmentRow,
  orderId: string,
  target: ProviderName,
): Promise<{ allowed: boolean; reason?: string; adopt?: CreateShipmentResult }> {
  if (row.waybill || row.provider_order_id) {
    return { allowed: false, reason: `Already booked with ${row.provider ?? "delhivery"} — cancel it there first.` };
  }
  const startedAt = row.booking_started_at ? new Date(row.booking_started_at).getTime() : 0;
  if (row.stage === "booking" && Date.now() - startedAt < BOOKING_STALE_MS) {
    return { allowed: false, reason: "A booking is in progress for this order." };
  }
  const current = getProvider(isProviderName(row.provider) ? row.provider : "delhivery");
  if (current.name !== target) {
    const prior = await current.findExisting(orderId).catch(() => null);
    if (prior?.waybill) return { allowed: false, adopt: prior };
  }
  return { allowed: true };
}
