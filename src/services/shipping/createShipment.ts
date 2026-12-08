import { supabaseAdmin } from "../../lib/supabase.js";
import { ApiError } from "../../middleware/errors.js";
import type { CreateShipmentResult, ProviderName, ShipAddress, ShippingProvider } from "../../lib/shipping/provider.js";
import { defaultProviderName, getProvider, rowProviderName } from "../../lib/shipping/registry.js";
import { buildPackage, deriveSku, type ShipmentPackage } from "../../lib/shipping/package.js";
import { isMissingColumnError, writeWithOptionalColumns } from "../../lib/dbCompat.js";
import { notifyOrderEvent } from "../../lib/orderNotifications.js";
import { orderOnlyMode } from "../../lib/shipping/providers/shiprocket/index.js";
import { env } from "../../config/env.js";

/**
 * Delhivery only (production's rule, origin/main createShipment.ts): denim is
 * predictable — used only when a product's weight_g hasn't been set yet.
 * Shiprocket never uses it: its parcel comes from buildPackage (package.ts),
 * which refuses to book on a missing weight.
 */
const FALLBACK_ITEM_WEIGHT_G = 650;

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
  recovered_from?: string | null;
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
 * twice. Records the courier the attempt is made with, explicitly.
 */
async function claimBooking(shipmentId: string, provider: ProviderName): Promise<"claimed" | "busy" | "unmigrated"> {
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
    if (isMissingColumnError(error)) return "unmigrated";
    throw new ApiError(500, error.message);
  }
  return data ? "claimed" : "busy";
}

export interface CreateShipmentOptions {
  /**
   * Set by an operator (admin panel) to move an order whose shipment row is a
   * Delhivery attempt that never got an AWB over to Shiprocket, after checking
   * in the Delhivery panel that nothing was booked there. Only honoured while
   * SHIPPING_PROVIDER_DEFAULT=shiprocket; otherwise (and without it) such a
   * row is retried with Delhivery, exactly as production does.
   */
  confirmNoDelhiveryBooking?: boolean;
  /**
   * Who is asking: "admin" (the admin panel's button) or "auto" (the job
   * worker — checkout's immediate attempt, the cron, the drain). Default
   * "auto". A row recovered from Shiprocket (recovery.ts) is only ever booked
   * by "admin". For Shiprocket, "auto" stops once the Shiprocket order exists
   * when SHIPROCKET_AUTO_BOOKING=order (the default); "admin" goes on to the
   * AWB wherever booking is enabled.
   */
  trigger?: "admin" | "auto";
  /** Admin only, Shiprocket only: the courier to assign (courier company id). */
  courierId?: string;
}

/** Whether a Shiprocket attempt stops once the Shiprocket order exists. */
function stopsAfterOrder(opts: CreateShipmentOptions): boolean {
  if (orderOnlyMode()) return true; // live booking switched off: order records only
  return (opts.trigger ?? "auto") === "auto" && env.SHIPROCKET_AUTO_BOOKING === "order";
}

/** "waybill" was production's (Delhivery) wording; Shiprocket messages say AWB. */
function alreadyShipped(waybill: string, provider: ProviderName): CreateShipmentOutcome {
  return {
    ok: true,
    message: provider === "delhivery" ? `Already shipped — waybill ${waybill}.` : `Already shipped — AWB ${waybill}.`,
    alreadyShipped: true,
    waybill,
    provider,
  };
}

/**
 * The ONLY function allowed to create courier bookings. Admin trigger, the
 * checkout attempt and the cron worker all call this.
 *
 * The courier: a NEW shipment uses SHIPPING_PROVIDER_DEFAULT (default
 * Delhivery); an existing shipment row keeps the courier recorded on it.
 *
 * Idempotent:
 *  1. a shipment row is inserted (or reused) BEFORE any courier call, with its
 *     provider written explicitly;
 *  2. the row is claimed, so concurrent attempts can't both book;
 *  3. (Shiprocket) after an earlier attempt, Shiprocket is asked whether it
 *     already has a booking for this order and the booking resumes from
 *     recorded progress instead of starting over;
 *  4. after booking, the order is re-read: if it was cancelled meanwhile,
 *     a Shiprocket booking is cancelled immediately; a Delhivery booking is
 *     flagged for the operator (production never makes that extra call).
 */
export async function createShipmentForOrder(orderId: string, opts: CreateShipmentOptions = {}): Promise<CreateShipmentOutcome> {
  const { data: order, error: oErr } = await supabaseAdmin
    .from("orders")
    .select("*, items:order_items(*)")
    .eq("id", orderId)
    .maybeSingle();
  if (oErr) throw new ApiError(500, oErr.message);
  if (!order) throw new ApiError(404, "Order not found.");

  /*
   * A cancelled order must never be handed to the courier. The create job is
   * queued at checkout and survives independently of the order, so without
   * this an order cancelled while its job was still pending would be manifested
   * afterwards — the customer cancels, and a parcel goes out anyway.
   */
  if (order.status === "cancelled" || order.fulfillment_status === "Cancelled") {
    return { ok: false, classification: "permanent", message: "Order is cancelled — no shipment was created." };
  }
  // Same reasoning for a deleted order: it has left the working lists, so
  // nothing should be handed to the courier on its behalf.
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
  if (existing?.waybill) return alreadyShipped(existing.waybill as string, rowProviderName(existing));

  // Moved from Shiprocket to Delhivery by an admin (recovery.ts): never booked
  // automatically — only the admin's explicit "Send to Delhivery".
  if (existing?.recovered_from && (opts.trigger ?? "auto") !== "admin") {
    return {
      ok: false,
      classification: "permanent",
      provider: rowProviderName(existing),
      message: `This order was moved from ${String(existing.recovered_from)} by an admin and is booked only from the admin panel (“Send to Delhivery”). No automatic booking.`,
    };
  }

  // Order-only mode: the Shiprocket order already exists — never a second one.
  // (With booking enabled the row is resumed instead: AWB from this order.)
  if (existing?.provider === "shiprocket" && existing.provider_order_id && existing.stage === "order_created" && stopsAfterOrder(opts)) {
    return {
      ok: true,
      message: `Shiprocket order ${existing.provider_order_id} already exists for this order.`,
      alreadyCreated: true,
      providerOrderId: existing.provider_order_id as string,
      provider: "shiprocket",
    };
  }

  /*
   * The courier is fixed by the row once it exists; the default is consulted
   * for new rows only. The one exception is an operator's explicit move of a
   * Delhivery row that never got an AWB to Shiprocket — and only once
   * Shiprocket is the default courier.
   */
  let providerName: ProviderName = existing ? rowProviderName(existing) : defaultProviderName();
  if (
    existing &&
    providerName === "delhivery" &&
    opts.confirmNoDelhiveryBooking &&
    defaultProviderName() === "shiprocket"
  ) {
    providerName = "shiprocket";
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
      if (raced?.waybill) return alreadyShipped(raced.waybill as string, rowProviderName(raced));
      row = raced as ShipmentRow | null;
      if (!row) throw new ApiError(500, "Shipment row vanished during creation.");
      // The other request created the row: its courier stands.
      providerName = rowProviderName(row);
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
  if (claim === "unmigrated" && providerName === "shiprocket") {
    return { ok: false, classification: "permanent", message: "Run supabase/shipping-v2.sql and shipping-v3.sql before booking with Shiprocket." };
  }

  try {
    // Delhivery keeps working on a database without shipping-v2.sql (as
    // production does): no claim columns → no claim, the booking still runs.
    if (providerName === "delhivery") return await bookDelhivery(order, row, provider, claim === "unmigrated");
    return await bookShiprocket(order, row, provider, opts);
  } catch (err) {
    // Never leave a claim behind on an unexpected error.
    await updateShipment(shipmentId, { stage: "failed", booking_started_at: null });
    throw err;
  }
}

/**
 * Delhivery booking — production's behaviour (origin/main
 * services/shipping/createShipment.ts), step for step:
 *   - no "find existing by reference" lookup (production never made one);
 *   - weight = Σ (products.weight_g || 650) × quantity, no dimensions sent,
 *     and the same "used a 650g default" message when any weight was missing;
 *   - declared value = subtotal − discount; COD amount = declared value;
 *   - ONE Delhivery call (POST /api/cmu/create.json); on success the order
 *     moves to Manifested and the customer gets the "order_shipped" message.
 * Shiprocket's packaging rule (SHIPPING_PACKAGING, required weights) does not
 * apply here.
 */
async function bookDelhivery(
  order: Record<string, unknown>,
  row: ShipmentRow,
  provider: ShippingProvider,
  unmigrated: boolean,
): Promise<CreateShipmentOutcome> {
  const orderId = order.id as string;
  const shipmentId = row.id;

  const markFailed = async (message: string): Promise<CreateShipmentOutcome> => {
    await updateShipment(shipmentId, {
      status: "failed",
      create_response: { error: message },
      updated_at: new Date().toISOString(),
      stage: "failed",
      booking_started_at: null,
      last_error: message.slice(0, 1000),
    });
    return { ok: false, classification: "permanent", provider: "delhivery", message };
  };

  const items = (order.items as { product_handle: string; title: string; size: string; price: number; quantity: number; sku?: string | null }[]) ?? [];
  if (!items.length) return markFailed("Order has no items.");

  const handles = [...new Set(items.map((i) => i.product_handle))];
  const { data: products } = await supabaseAdmin
    .from("products")
    .select("handle, weight_g, is_shippable, sku")
    .in("handle", handles);
  const productByHandle = new Map((products ?? []).map((p) => [p.handle as string, p]));

  const unshippable = items.filter((i) => productByHandle.get(i.product_handle)?.is_shippable === false);
  if (unshippable.length) return markFailed(`Order contains non-shippable product(s): ${unshippable.map((i) => i.title).join(", ")}.`);

  // Production's weight rule, unchanged.
  let totalWeightG = 0;
  let anyWeightMissing = false;
  for (const item of items) {
    const w = productByHandle.get(item.product_handle)?.weight_g as number | null | undefined;
    if (!w) anyWeightMissing = true;
    totalWeightG += (w || FALLBACK_ITEM_WEIGHT_G) * item.quantity;
  }

  // Production's arithmetic, unchanged (declaredValue = subtotal − discount).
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

  // The adapter (providers/delhivery/index.ts → toDelhiveryInput) sends
  // exactly production's payload: title × quantity lines, declaredValue
  // (= payable here), codAmount for COD, total weight, no dimensions.
  const result = await provider.createShipment({
    orderId,
    shipTo,
    paymentMode: isCod ? "cod" : "prepaid",
    items: items.map((i) => ({
      title: i.title,
      quantity: i.quantity,
      unitPrice: i.price,
      sku: i.sku || deriveSku(productByHandle.get(i.product_handle)?.sku as string | null, i.product_handle, i.size),
    })),
    itemsTotal: subtotal,
    discount,
    shippingCharges: 0,
    payable: declaredValue,
    weightG: totalWeightG,
  });

  if (!result.ok) {
    const message = result.error?.message ?? "Delhivery rejected the shipment.";
    await updateShipment(shipmentId, {
      status: "failed",
      declared_g: totalWeightG,
      create_response: result.raw,
      updated_at: new Date().toISOString(),
      stage: "failed",
      booking_started_at: null,
      last_error: message.slice(0, 1000),
    });
    return { ok: false, provider: "delhivery", classification: result.error?.classification ?? "transient", message };
  }

  const waybill = result.waybill!;
  const { error: shipUpdateErr } = await writeWithOptionalColumns(
    {
      waybill,
      provider: "delhivery",
      status: result.status || "Manifested",
      declared_g: totalWeightG,
      create_response: result.raw,
      updated_at: new Date().toISOString(),
      stage: "booked",
      booking_started_at: null,
      last_error: null,
    },
    SHIPMENT_OPTIONAL_COLUMNS,
    (r) => supabaseAdmin.from("shipments").update(r).eq("id", shipmentId),
  );
  if (shipUpdateErr) {
    console.error(`Shipment ${shipmentId} created on Delhivery (waybill ${waybill}) but the DB update failed:`, shipUpdateErr.message);
  }

  /*
   * Was the order cancelled while it was being booked? Production never
   * re-checks (and then overwrote the cancellation with "Manifested"). No
   * extra Delhivery call is made here — production's flow has none — but the
   * cancelled order is left alone and the live booking is flagged.
   */
  const { data: now } = await supabaseAdmin.from("orders").select("status, fulfillment_status, deleted_at").eq("id", orderId).maybeSingle();
  let cancelRequested = false;
  if (!unmigrated) {
    const { data: s } = await supabaseAdmin.from("shipments").select("cancel_requested_at").eq("id", shipmentId).maybeSingle();
    cancelRequested = Boolean(s?.cancel_requested_at);
  }
  if (now?.status === "cancelled" || now?.fulfillment_status === "Cancelled" || now?.deleted_at || cancelRequested) {
    const message = `The order was cancelled while it was being booked, and Delhivery issued waybill ${waybill} — cancel it in the Delhivery panel.`;
    console.error(`RECONCILE REQUIRED: order ${orderId} cancelled during booking; Delhivery waybill ${waybill} is still live.`);
    await updateShipment(shipmentId, { stage: "cancel_failed", last_error: message });
    return { ok: false, classification: "permanent", provider: "delhivery", waybill, message };
  }

  // First transition after creation — always a forward move from
  // Pending/Confirmed (production's update, unchanged).
  const { error: orderUpdateErr } = await supabaseAdmin
    .from("orders")
    .update({ fulfillment_status: "Manifested" })
    .eq("id", orderId);
  if (orderUpdateErr) {
    console.error(`Order ${orderId} shipped (waybill ${waybill}) but fulfillment_status update failed:`, orderUpdateErr.message);
  }

  // The customer's "it's on the way" message, with the tracking number —
  // production's one notification for a Delhivery booking.
  void notifyOrderEvent("order_shipped", orderId, { waybill });
  // A row an admin moved here from Shiprocket was never confirmed at checkout
  // (Shiprocket orders are confirmed by Shiprocket's acceptance): confirm it
  // now. Ordinary Delhivery orders were confirmed at checkout — unchanged.
  if (row.recovered_from) void notifyOrderEvent("order_confirmed", orderId);

  return {
    ok: true,
    waybill,
    provider: "delhivery",
    message: anyWeightMissing
      ? `Shipment created — waybill ${waybill}. Some items had no weight set; used a ${FALLBACK_ITEM_WEIGHT_G}g default per unit.`
      : `Shipment created — waybill ${waybill}.`,
  };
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

/**
 * The Shiprocket parcel for an order: its items, their products, and the
 * packed weight + measured size (package.ts) — or why it can't be shipped.
 * Never guesses a weight. Shared by booking and the admin courier quote.
 */
export async function packageForOrder(order: Record<string, unknown>): Promise<
  | { ok: true; items: OrderItemRow[]; productByHandle: Map<string, Record<string, unknown>>; pkg: ShipmentPackage }
  | { ok: false; message: string }
> {
  const items = (order.items as OrderItemRow[]) ?? [];
  if (!items.length) return { ok: false, message: "Order has no items." };

  const handles = [...new Set(items.map((i) => i.product_handle))];
  const { data: products } = await supabaseAdmin
    .from("products")
    .select("handle, title, weight_g, is_shippable, sku")
    .in("handle", handles);
  const productByHandle = new Map((products ?? []).map((p) => [p.handle as string, p as Record<string, unknown>]));

  const unknown = items.filter((i) => !productByHandle.has(i.product_handle));
  if (unknown.length) {
    return { ok: false, message: `Order contains product(s) no longer in the catalogue: ${unknown.map((i) => i.title).join(", ")} — their weight can't be looked up.` };
  }
  const unshippable = items.filter((i) => productByHandle.get(i.product_handle)?.is_shippable === false);
  if (unshippable.length) return { ok: false, message: `Order contains non-shippable product(s): ${unshippable.map((i) => i.title).join(", ")}.` };

  const packed = buildPackage(
    items.map((i) => ({ title: i.title, quantity: i.quantity, weightG: productByHandle.get(i.product_handle)?.weight_g as number | null })),
  );
  if (!packed.ok) return { ok: false, message: `Package details are incomplete: ${packed.errors.join(" ")}` };
  if (packed.pkg.fallbackWeightTitles.length) {
    console.warn(
      `[shipping] order ${String(order.id ?? "").slice(0, 8)}: no products.weight_g for ${packed.pkg.fallbackWeightTitles.join(", ")} — ` +
        `declared at the configured fallback weight per unit (SHIPPING_PACKAGING.fallbackItemWeightG).`,
    );
  }
  return { ok: true, items, productByHandle, pkg: packed.pkg };
}

/** Shiprocket booking — the multi-step flow (providers/shiprocket). */
async function bookShiprocket(
  order: Record<string, unknown>,
  row: ShipmentRow,
  provider: ShippingProvider,
  opts: CreateShipmentOptions,
): Promise<CreateShipmentOutcome> {
  const stopAfterOrder = stopsAfterOrder(opts);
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
    if (prior?.providerOrderId && stopAfterOrder) {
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
      // PRE_FLIGHT: stopped before any Shiprocket call (recovery.ts relies on it).
      create_response: { error: message, code: "PRE_FLIGHT" },
      last_error: message.slice(0, 1000),
    });
    return { ok: false, classification: "permanent", provider: "shiprocket", message };
  };

  const packing = await packageForOrder(order);
  if (!packing.ok) return stop(packing.message);
  const { items, productByHandle, pkg } = packing;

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
    stopAfterOrder,
    courierId: opts.courierId,
  });

  if (!result.ok) {
    const message = result.error?.message ?? "Shiprocket rejected the shipment.";
    await updateShipment(shipmentId, {
      status: "failed",
      provider: "shiprocket",
      ...packageColumns(pkg),
      // The adapter's error code is kept: recovery.ts tells a refusal made
      // before any Shiprocket call (BOOKING_DISABLED, INVALID_ORDER) from an
      // outcome that may have reached Shiprocket.
      create_response: result.raw ?? { error: message, code: result.error?.code ?? null },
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

  // The customer's order confirmation — sent only now that Shiprocket has
  // accepted the order (pricing.ts holds it back for Shiprocket orders).
  // At most once per order: an admin retry or a recovered order finds the
  // earlier send in whatsapp_notifications and sends nothing.
  void notifyOrderEvent("order_confirmed", orderId);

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
  void notifyOrderEvent("order_confirmed", orderId); // no-op if already sent at order creation
  void notifyOrderEvent("shipment_created", orderId, tracking);
  void notifyOrderEvent("order_shipped", orderId, tracking);

  return {
    ok: true,
    waybill,
    provider: "shiprocket",
    message: `${verb} — ${result.courierName ?? "courier"} AWB ${waybill}.`,
  };
}
