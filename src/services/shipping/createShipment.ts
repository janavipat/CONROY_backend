import { supabaseAdmin } from "../../lib/supabase.js";
import { ApiError } from "../../middleware/errors.js";
import type { CreateShipmentResult, ProviderName, ShipAddress, ShippingProvider } from "../../lib/shipping/provider.js";
import { activeProvider, isProviderName } from "../../lib/shipping/registry.js";
import { buildPackage, deriveSku, type ShipmentPackage } from "../../lib/shipping/package.js";
import { isMissingColumnError, writeWithOptionalColumns } from "../../lib/dbCompat.js";
import { notifyOrderEvent } from "../../lib/orderNotifications.js";
import { orderOnlyMode } from "../../lib/shipping/providers/shiprocket/index.js";

const REQUIRED_ADDRESS_FIELDS = ["ship_name", "ship_phone", "ship_line1", "ship_city", "ship_state", "ship_pincode"] as const;

/** Columns added by shipping-v2.sql / shipping-v3.sql. Writes drop them if not applied yet. */
export const SHIPMENT_OPTIONAL_COLUMNS = [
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
  // shipping-v4.sql
  "provider_order_created_at",
  // shipping-v3.sql
  "manifest_url",
  "package_length_cm",
  "package_breadth_cm",
  "package_height_cm",
  "package_box",
  "shipping_charge",
  "pickup_status",
  "pickup_token",
  "last_tracking_at",
  "last_tracking_status",
] as const;

/** A booking claim older than this is presumed abandoned (process killed). */
const BOOKING_STALE_MS = 5 * 60_000;

/** Fulfilment states from which booking may move an order to Manifested. */
const PRE_MANIFEST = ["Pending", "Confirmed", "Processing", "Packed"];

/**
 * Shipping charged to the customer, rupees. CONROY ships free — orders carry
 * no shipping charge column — so this is the real value, not a placeholder.
 */
const CUSTOMER_SHIPPING_CHARGE = 0;

export interface CreateShipmentOutcome {
  ok: boolean;
  message: string;
  alreadyShipped?: boolean;
  /** The Shiprocket order already existed for this CONROY order (order-only mode). */
  alreadyCreated?: boolean;
  /** Shiprocket's order id, once the Shiprocket order exists. */
  providerOrderId?: string;
  waybill?: string;
  provider?: ProviderName;
  /** Set only when !ok — tells the job worker whether to retry or go dead. */
  classification?: "transient" | "permanent";
}

interface ShipmentRow {
  id: string;
  order_id?: string | null;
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

async function updateShipment(id: string, patch: Record<string, unknown>): Promise<void> {
  const { error } = await writeWithOptionalColumns(patch, SHIPMENT_OPTIONAL_COLUMNS, (row) =>
    supabaseAdmin.from("shipments").update(row).eq("id", id),
  );
  if (error) console.error(`Shipment ${id} update failed:`, error.message);
}

/**
 * Payment gate: the courier only ever receives orders whose payment state is
 * established. COD is confirmed at checkout; "paid" must carry the Razorpay
 * payment id written by the verified-payment path. A "paid" order without one
 * (the old unverified POST /orders path, or demo mode) is never shipped, and
 * neither is a failed, pending or cancelled payment.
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
 * twice.
 */
async function claimBooking(shipmentId: string): Promise<"claimed" | "busy" | "unmigrated"> {
  const now = new Date();
  const staleBefore = new Date(now.getTime() - BOOKING_STALE_MS).toISOString();
  const { data, error } = await supabaseAdmin
    .from("shipments")
    .update({ stage: "booking", booking_started_at: now.toISOString(), provider: "shiprocket" })
    .eq("id", shipmentId)
    .or(claimableFilter(staleBefore))
    .select("id")
    .maybeSingle();
  if (error) {
    if (isMissingColumnError(error)) return "unmigrated";
    throw new ApiError(500, error.message);
  }
  return data ? "claimed" : "busy";
}

export interface CreateShipmentOptions {
  /**
   * Set by an operator (admin panel) to book an order whose shipment row is a
   * Delhivery attempt from before the switch that never got an AWB, after
   * checking in the Delhivery panel that nothing was booked there. Without it
   * such an order is never re-booked automatically: Delhivery can no longer be
   * asked, and a timed-out Delhivery create may have succeeded.
   */
  confirmNoDelhiveryBooking?: boolean;
}

/**
 * The ONLY function allowed to create courier bookings. Admin trigger, the
 * checkout attempt and the cron worker all call this. Idempotent:
 *  1. a shipment row is inserted (or reused) BEFORE any courier call;
 *  2. the row is claimed, so concurrent attempts can't both book;
 *  3. after an earlier attempt, Shiprocket is asked whether it already has a
 *     booking for this order (a timed-out create may have succeeded) and the
 *     booking resumes from recorded progress instead of starting over;
 *  4. after booking, the order is re-read: if it was cancelled meanwhile, the
 *     courier booking is cancelled immediately and the order is left alone.
 */
export async function createShipmentForOrder(orderId: string, opts: CreateShipmentOptions = {}): Promise<CreateShipmentOutcome> {
  const { data: order, error: oErr } = await supabaseAdmin
    .from("orders")
    .select("*, items:order_items(*)")
    .eq("id", orderId)
    .maybeSingle();
  if (oErr) throw new ApiError(500, oErr.message);
  if (!order) throw new ApiError(404, "Order not found.");

  // A cancelled order must never be handed to the courier. The create job is
  // queued at checkout and survives independently of the order.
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
      message: `Missing structured address field(s): ${missing.join(", ")}. Edit the order with the customer's full address first.`,
    };
  }

  // Idempotency layer 1 (DB): a shipment row already exists for this order.
  const { data: existing } = await supabaseAdmin.from("shipments").select("*").eq("order_id", orderId).maybeSingle();
  if (existing?.waybill) {
    return {
      ok: true,
      message: `Already shipped — AWB ${existing.waybill}.`,
      alreadyShipped: true,
      waybill: existing.waybill as string,
      provider: isProviderName(existing.provider) ? existing.provider : "delhivery",
    };
  }
  // Order-only mode: the Shiprocket order already exists — never a second one.
  // (With booking enabled the row is resumed instead: AWB from this order.)
  if (existing?.provider === "shiprocket" && existing.provider_order_id && existing.stage === "order_created" && orderOnlyMode()) {
    return {
      ok: true,
      message: `Shiprocket order ${existing.provider_order_id} already exists for this order.`,
      alreadyCreated: true,
      providerOrderId: existing.provider_order_id as string,
      provider: "shiprocket",
    };
  }

  // A row from the Delhivery era (provider unset = written before the column
  // was read, i.e. Delhivery). It has no AWB, but a Delhivery create that
  // timed out may still have booked: only an operator can rule that out now.
  const legacyAttempt = existing && existing.provider !== "shiprocket";
  if (legacyAttempt && !opts.confirmNoDelhiveryBooking) {
    return {
      ok: false,
      classification: "permanent",
      provider: "delhivery",
      message:
        "This order has a Delhivery booking attempt from before the switch to Shiprocket. Check the Delhivery panel that nothing was booked for it, then book it with Shiprocket from the admin panel.",
    };
  }

  let row = existing as ShipmentRow | null;
  if (!row) {
    const { data: inserted, error: insErr } = await supabaseAdmin
      .from("shipments")
      .insert({ order_id: orderId, ref_no: orderId, status: "pending", provider: "shiprocket" })
      .select("*")
      .single();
    if (insErr) {
      // 23505 = another concurrent request beat us to the insert.
      if (insErr.code !== "23505") throw new ApiError(500, insErr.message);
      const { data: raced } = await supabaseAdmin.from("shipments").select("*").eq("order_id", orderId).maybeSingle();
      if (raced?.waybill) {
        return { ok: true, message: `Already shipped — AWB ${raced.waybill}.`, alreadyShipped: true, waybill: raced.waybill as string };
      }
      row = raced as ShipmentRow | null;
      if (!row) throw new ApiError(500, "Shipment row vanished during creation.");
    } else {
      row = inserted as ShipmentRow;
    }
  }
  const shipmentId = row.id;
  const provider = activeProvider();

  // Idempotency layer 2: one booking attempt at a time.
  const claim = await claimBooking(shipmentId);
  if (claim === "busy") {
    return { ok: false, classification: "transient", message: "A booking for this order is already in progress." };
  }
  if (claim === "unmigrated") {
    return { ok: false, classification: "permanent", message: "Run supabase/shipping-v2.sql and shipping-v3.sql before booking with Shiprocket." };
  }

  try {
    return await bookClaimed(order, row, provider);
  } catch (err) {
    // Never leave a claim behind on an unexpected error.
    await updateShipment(shipmentId, { stage: "failed", booking_started_at: null });
    throw err;
  }
}

interface OrderItemRow {
  product_handle: string;
  title: string;
  size: string;
  price: number;
  quantity: number;
  sku?: string | null;
  hsn?: string | null;
}

async function bookClaimed(order: Record<string, unknown>, row: ShipmentRow, provider: ShippingProvider): Promise<CreateShipmentOutcome> {
  const orderId = order.id as string;
  const shipmentId = row.id;

  // Idempotency layer 3: any earlier attempt — including one abandoned
  // mid-booking (a stale 'booking' claim we just took over) — may have
  // reached Shiprocket.
  const previousAttempt = Boolean(row.status === "failed" || row.provider_order_id || row.stage);
  let resume = row.provider_order_id
    ? { providerOrderId: row.provider_order_id ?? undefined, providerShipmentId: row.provider_shipment_id ?? undefined }
    : undefined;
  if (previousAttempt && row.provider === "shiprocket") {
    const prior = await provider.findExisting(orderId).catch(() => null);
    if (prior?.waybill) return finalizeBooking(order, row, provider, prior, "Recovered an existing Shiprocket booking");
    // An earlier attempt created the Shiprocket order but never recorded it
    // (lost reply, timeout, killed process): adopt it — never create another.
    if (prior?.providerOrderId && orderOnlyMode()) {
      return finalizeOrderCreated(order, row, provider, { ...prior, stage: "order_created" }, "Recovered the existing Shiprocket order");
    }
    if (prior?.providerOrderId) resume = { providerOrderId: prior.providerOrderId, providerShipmentId: prior.providerShipmentId };
  }

  const stop = async (message: string): Promise<CreateShipmentOutcome> => {
    await updateShipment(shipmentId, {
      status: "failed",
      stage: "failed",
      booking_started_at: null,
      provider: "shiprocket",
      create_response: { error: message },
      last_error: message.slice(0, 1000),
    });
    return { ok: false, classification: "permanent", provider: "shiprocket", message };
  };

  const items = (order.items as OrderItemRow[]) ?? [];
  if (!items.length) return stop("Order has no items.");

  const handles = [...new Set(items.map((i) => i.product_handle))];
  const { data: products } = await supabaseAdmin
    .from("products")
    .select("handle, title, weight_g, is_shippable, sku")
    .in("handle", handles);
  const productByHandle = new Map((products ?? []).map((p) => [p.handle as string, p]));

  const unknown = items.filter((i) => !productByHandle.has(i.product_handle));
  if (unknown.length) return stop(`Order contains product(s) no longer in the catalogue: ${unknown.map((i) => i.title).join(", ")} — their weight can't be looked up.`);
  const unshippable = items.filter((i) => productByHandle.get(i.product_handle)?.is_shippable === false);
  if (unshippable.length) return stop(`Order contains non-shippable product(s): ${unshippable.map((i) => i.title).join(", ")}.`);

  const packed = buildPackage(
    items.map((i) => ({ title: i.title, quantity: i.quantity, weightG: productByHandle.get(i.product_handle)?.weight_g as number | null })),
  );
  if (!packed.ok) return stop(`Package details are incomplete: ${packed.errors.join(" ")}`);
  const pkg = packed.pkg;

  const subtotal = Number(order.subtotal ?? 0);
  const discount = Number(order.discount ?? 0);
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
    // CONROY's checkout collects one address: billing is the delivery address.
    email: await customerEmail(order),
    paymentMode: isCod ? "cod" : "prepaid",
    currency: (order.currency as string) || "INR",
    items: items.map((i) => ({
      title: i.title,
      quantity: i.quantity,
      unitPrice: i.price,
      sku: i.sku || deriveSku(productByHandle.get(i.product_handle)?.sku as string | null, i.product_handle, i.size),
      hsn: i.hsn ?? null,
    })),
    itemsTotal: subtotal,
    discount,
    shippingCharges: CUSTOMER_SHIPPING_CHARGE,
    payable: subtotal - discount + CUSTOMER_SHIPPING_CHARGE,
    weightG: pkg.weightG,
    dimensionsCm: pkg.dimensionsCm,
    resume,
  });

  if (!result.ok) {
    const message = result.error?.message ?? "Shiprocket rejected the shipment.";
    await updateShipment(shipmentId, {
      status: "failed",
      provider: "shiprocket",
      ...packageColumns(pkg),
      create_response: result.raw ?? { error: message },
      // Keep partial progress so the retry resumes instead of re-creating.
      ...(result.providerOrderId ? { provider_order_id: result.providerOrderId, provider_shipment_id: result.providerShipmentId } : {}),
      stage: result.stage ?? "failed",
      booking_started_at: null,
      last_error: message.slice(0, 1000),
    });
    return { ok: false, provider: "shiprocket", classification: result.error?.classification ?? "transient", message };
  }

  // Order-only mode: the Shiprocket order exists, no AWB by design.
  if (!result.waybill && result.stage === "order_created") {
    return finalizeOrderCreated(order, row, provider, result, "Shiprocket order created", pkg);
  }
  return finalizeBooking(order, row, provider, result, "Shipment created", pkg);
}

/**
 * Records a Shiprocket ORDER (order-only mode: no AWB, courier, label or
 * pickup — those are a separate, later step). Only called once Shiprocket has
 * returned the order and shipment ids. Guards against a cancellation that
 * landed meanwhile, like finalizeBooking.
 */
async function finalizeOrderCreated(
  order: Record<string, unknown>,
  row: ShipmentRow,
  provider: ShippingProvider,
  result: CreateShipmentResult,
  verb: string,
  pkg?: ShipmentPackage,
): Promise<CreateShipmentOutcome> {
  const orderId = order.id as string;
  if (!result.providerOrderId) {
    // Defensive: never mark a shipment created without Shiprocket's id.
    await updateShipment(row.id, { status: "failed", stage: "failed", booking_started_at: null, last_error: "Shiprocket did not return an order id." });
    return { ok: false, classification: "transient", provider: "shiprocket", message: "Shiprocket did not return an order id." };
  }
  await updateShipment(row.id, {
    provider: "shiprocket",
    status: "Shiprocket Order Created",
    stage: "order_created",
    ...(pkg ? packageColumns(pkg) : {}),
    create_response: result.raw,
    provider_order_id: result.providerOrderId,
    provider_shipment_id: result.providerShipmentId ?? null,
    provider_order_created_at: new Date().toISOString(),
    ...(result.shippingCharge !== undefined ? { shipping_charge: result.shippingCharge } : {}),
    booking_started_at: null,
    last_error: null,
  });

  // Was the order cancelled while the Shiprocket order was being created?
  const { data: now } = await supabaseAdmin.from("orders").select("status, fulfillment_status, deleted_at").eq("id", orderId).maybeSingle();
  const { data: s } = await supabaseAdmin.from("shipments").select("cancel_requested_at").eq("id", row.id).maybeSingle();
  if (now?.status === "cancelled" || now?.fulfillment_status === "Cancelled" || now?.deleted_at || s?.cancel_requested_at) {
    const cancel = await provider.cancelBooking({
      providerOrderId: result.providerOrderId,
      providerShipmentId: result.providerShipmentId,
      externalRef: orderId,
      booked: false,
    } as Parameters<ShippingProvider["cancelBooking"]>[0]);
    if (cancel.outcome === "cancelled" || cancel.outcome === "cancel_requested" || cancel.outcome === "not_found") {
      await updateShipment(row.id, { status: "Cancelled", stage: "cancelled", cancelled_at: new Date().toISOString() });
      return { ok: false, classification: "permanent", provider: "shiprocket", message: `The order was cancelled while it was being sent; Shiprocket order ${result.providerOrderId} was cancelled.` };
    }
    console.error(`RECONCILE REQUIRED: order ${orderId} was cancelled but Shiprocket order ${result.providerOrderId} could not be cancelled (${cancel.outcome}: ${cancel.message ?? ""}).`);
    await updateShipment(row.id, { stage: "cancel_failed" });
    return {
      ok: false,
      classification: "permanent",
      provider: "shiprocket",
      message: `The order was cancelled after Shiprocket order ${result.providerOrderId} was created — cancel it in the Shiprocket panel.`,
    };
  }

  return {
    ok: true,
    provider: "shiprocket",
    providerOrderId: result.providerOrderId,
    message: `${verb} — Shiprocket order ${result.providerOrderId} (NEW; no courier assigned yet).`,
  };
}

/**
 * The customer's email: the one given at checkout, otherwise the one on their
 * own CONROY account (users.email, matched by the order's phone). Email is
 * optional at checkout but Shiprocket requires one; both are the customer's
 * real address — nothing is substituted. Undefined when neither exists.
 */
async function customerEmail(order: Record<string, unknown>): Promise<string | undefined> {
  const own = String(order.email ?? "").trim();
  if (own) return own;
  const phone = String(order.phone ?? "").trim();
  if (!phone) return undefined;
  const { data } = await supabaseAdmin.from("users").select("email").eq("phone", phone).maybeSingle();
  const account = String(data?.email ?? "").trim();
  return account || undefined;
}

function packageColumns(pkg: ShipmentPackage): Record<string, unknown> {
  return {
    declared_g: pkg.weightG,
    package_length_cm: pkg.dimensionsCm.length,
    package_breadth_cm: pkg.dimensionsCm.breadth,
    package_height_cm: pkg.dimensionsCm.height,
    package_box: pkg.boxCode,
  };
}

/** Records a successful booking, then guards against a cancellation that landed meanwhile. */
async function finalizeBooking(
  order: Record<string, unknown>,
  row: ShipmentRow,
  provider: ShippingProvider,
  result: CreateShipmentResult,
  verb: string,
  pkg?: ShipmentPackage,
): Promise<CreateShipmentOutcome> {
  const orderId = order.id as string;
  const waybill = result.waybill!;

  await updateShipment(row.id, {
    waybill,
    provider: "shiprocket",
    status: result.status || "AWB Assigned",
    ...(pkg ? packageColumns(pkg) : {}),
    ...(result.appliedWeightKg ? { actual_weight_g: Math.round(result.appliedWeightKg * 1000) } : {}),
    create_response: result.raw,
    provider_order_id: result.providerOrderId ?? null,
    provider_shipment_id: result.providerShipmentId ?? null,
    courier_name: result.courierName ?? null,
    courier_id: result.courierId ?? null,
    tracking_url: result.trackingUrl ?? provider.trackingUrl(waybill) ?? null,
    ...(result.labelUrl ? { label_url: result.labelUrl } : {}),
    ...(result.manifestUrl ? { manifest_url: result.manifestUrl } : {}),
    ...(result.shippingCharge !== undefined ? { shipping_charge: result.shippingCharge } : {}),
    pickup_status: result.pickupStatus ?? "not_requested",
    ...(result.pickupScheduledFor ? { pickup_scheduled_at: result.pickupScheduledFor } : {}),
    ...(result.pickupToken ? { pickup_token: result.pickupToken } : {}),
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
  const { data: s } = await supabaseAdmin.from("shipments").select("cancel_requested_at").eq("id", row.id).maybeSingle();
  const cancelRequested = Boolean(s?.cancel_requested_at);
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
        provider: "shiprocket",
        message: `The order was cancelled while it was being booked; the Shiprocket booking (AWB ${waybill}) was cancelled.`,
      };
    }
    console.error(`RECONCILE REQUIRED: order ${orderId} cancelled during booking but Shiprocket AWB ${waybill} could not be cancelled (${cancel.outcome}: ${cancel.message ?? ""}).`);
    await updateShipment(row.id, { stage: "cancel_failed" });
    return {
      ok: false,
      classification: "permanent",
      provider: "shiprocket",
      message: `The order was cancelled during booking and the courier booking ${waybill} could not be cancelled automatically — cancel it in the Shiprocket panel.`,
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
    console.error(`Order ${orderId} shipped (AWB ${waybill}) but fulfillment_status update failed:`, orderUpdateErr.message);
  }

  // The customer is told once: the Shiprocket order exists, and — through the
  // approved "shipped" template — its AWB and tracking link. Each event is
  // sent at most once per order (orderNotifications.ts).
  const tracking = { waybill, courierName: result.courierName ?? null, trackingUrl: result.trackingUrl ?? provider.trackingUrl(waybill) ?? null };
  void notifyOrderEvent("shipment_created", orderId, tracking);
  void notifyOrderEvent("order_shipped", orderId, tracking);

  return {
    ok: true,
    waybill,
    provider: "shiprocket",
    message: `${verb} — ${result.courierName ?? "courier"} AWB ${waybill}.`,
  };
}
