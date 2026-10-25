import { env } from "../../../../config/env.js";
import type {
  CourierOption,
  CreateShipmentInput,
  CreateShipmentResult,
  NormalizedShipmentEvent,
  ServiceabilityQuery,
  ServiceabilityResult,
  ShipmentRef,
  ShippingError,
  ShippingProvider,
  StructuredCancelResult,
  TrackingResult,
} from "../../provider.js";
import { activeTransport, ShiprocketAuthError, ShiprocketNetworkError, type SrRequest, type SrResponse } from "./transport.js";
import { normalizeShiprocketStatus } from "./status-map.js";

/**
 * Shiprocket (aggregator) provider.
 *
 * Booking is several API calls — serviceability → create order → assign AWB
 * → pickup → label — so a failure part-way returns the progress made
 * (providerOrderId / providerShipmentId, stage) and the next attempt resumes
 * from it instead of creating a second Shiprocket order.
 *
 * Safety switches (config/env.ts):
 *   SHIPROCKET_MODE=off   → every call fails permanently ("disabled")
 *   SHIPROCKET_MODE=mock  → in-process fake, no network
 *   SHIPROCKET_MODE=live  → read-only calls allowed; anything that creates or
 *                           cancels a real shipment ALSO needs
 *                           SHIPROCKET_LIVE_BOOKING_ENABLED=true
 */

const PERMANENT = (message: string, code?: string): ShippingError => ({ message, classification: "permanent", code });
const TRANSIENT = (message: string, code?: string): ShippingError => ({ message, classification: "transient", code });

/** Blocks writes unless explicitly allowed. Null = allowed. */
export function bookingBlockedReason(): string | null {
  if (env.SHIPROCKET_MODE === "off") return "Shiprocket is disabled (SHIPROCKET_MODE=off).";
  if (env.SHIPROCKET_MODE === "live" && !env.shiprocketLiveBookingAllowed) {
    return "Live Shiprocket booking is disabled (SHIPROCKET_LIVE_BOOKING_ENABLED is not true).";
  }
  return null;
}

async function call<T = Record<string, unknown>>(req: SrRequest): Promise<SrResponse<T> | { error: ShippingError }> {
  const transport = activeTransport();
  if (!transport) return { error: PERMANENT("Shiprocket is disabled (SHIPROCKET_MODE=off).", "DISABLED") };
  try {
    return await transport<T>(req);
  } catch (err) {
    if (err instanceof ShiprocketNetworkError) return { error: TRANSIENT(`Shiprocket unreachable: ${err.message}`, "NETWORK") };
    if (err instanceof ShiprocketAuthError) return { error: PERMANENT(err.message, "AUTH") };
    return { error: TRANSIENT(err instanceof Error ? err.message : String(err)) };
  }
}

function isError<T>(r: SrResponse<T> | { error: ShippingError }): r is { error: ShippingError } {
  return "error" in r;
}

/** Shiprocket replies 200 to some failures; HTTP status alone is not enough. */
function classifyStatus(status: number, body: unknown): ShippingError {
  // A reply we can't parse may hide a success: retry, and let findExisting
  // adopt whatever was created rather than assuming nothing was.
  if ((body as { malformed?: boolean } | null)?.malformed) return TRANSIENT(`Shiprocket sent an unreadable reply (HTTP ${status}).`, "MALFORMED");
  const message = describe(body) || `Shiprocket HTTP ${status}`;
  if (status === 401 || status === 403) return PERMANENT(message, "AUTH");
  if (status === 429 || status >= 500) return TRANSIENT(message);
  return PERMANENT(message);
}

function describe(body: unknown): string {
  const b = body as { message?: string; errors?: Record<string, string[]> } | null;
  if (!b) return "";
  const errs = b.errors ? Object.values(b.errors).flat().join("; ") : "";
  return [b.message, errs].filter(Boolean).join(" — ");
}

/** "+91 98765-43210" → "9876543210" (Shiprocket wants a 10-digit Indian number). */
export function shiprocketPhone(raw: string): string {
  const digits = raw.replace(/\D/g, "");
  return digits.length > 10 ? digits.slice(-10) : digits;
}

function istDateTime(iso?: string): string {
  const d = iso ? new Date(iso) : new Date();
  const ist = new Date(d.getTime() + 5.5 * 3_600_000);
  return ist.toISOString().replace("T", " ").slice(0, 16);
}

/** Picks a courier according to SHIPROCKET_COURIER_POLICY. Exported for tests. */
export function chooseCourier(
  couriers: CourierOption[],
  recommendedId: string | undefined,
  cod: boolean,
  policy = env.SHIPROCKET_COURIER_POLICY,
  fixedId = env.SHIPROCKET_COURIER_ID,
): CourierOption | null {
  const eligible = couriers.filter((c) => !cod || c.codAvailable);
  if (!eligible.length) return null;
  switch (policy) {
    case "fixed":
      return eligible.find((c) => c.courierId === fixedId) ?? null;
    case "cheapest":
      return [...eligible].sort((a, b) => (a.rate ?? Infinity) - (b.rate ?? Infinity))[0];
    case "fastest":
      return [...eligible].sort((a, b) => (a.estimatedDays ?? Infinity) - (b.estimatedDays ?? Infinity))[0];
    default:
      return eligible.find((c) => c.courierId === recommendedId) ?? eligible[0];
  }
}

interface SrCourier {
  courier_company_id: number;
  courier_name: string;
  rate?: number;
  freight_charge?: number;
  cod_charges?: number;
  cod: number;
  blocked?: number;
  estimated_delivery_days?: string;
  etd?: string;
}

async function checkServiceability(query: ServiceabilityQuery): Promise<ServiceabilityResult> {
  const empty = { ok: false, serviceable: false, codAvailable: false, prepaidAvailable: false };
  if (!env.SHIPROCKET_PICKUP_PINCODE) {
    return { ...empty, raw: null, error: PERMANENT("SHIPROCKET_PICKUP_PINCODE is not configured.") };
  }
  const res = await call<{ status?: number; message?: string; data?: { available_courier_companies?: SrCourier[]; recommended_courier_company_id?: number } }>({
    method: "GET",
    path: "/v1/external/courier/serviceability/",
    query: {
      pickup_postcode: env.SHIPROCKET_PICKUP_PINCODE,
      delivery_postcode: query.deliveryPincode,
      cod: query.cod ? 1 : 0,
      weight: ((query.weightG ?? 500) / 1000).toFixed(3),
      declared_value: query.declaredValue,
      length: query.dimensionsCm?.length,
      breadth: query.dimensionsCm?.width,
      height: query.dimensionsCm?.height,
    },
  });
  if (isError(res)) return { ...empty, raw: null, error: res.error };
  if (res.status !== 200) return { ...empty, raw: res.body, error: classifyStatus(res.status, res.body) };

  const list = (res.body?.data?.available_courier_companies ?? []).filter((c) => !c.blocked);
  const couriers: CourierOption[] = list.map((c) => ({
    courierId: String(c.courier_company_id),
    courierName: c.courier_name,
    rate: c.rate ?? c.freight_charge,
    estimatedDays: c.estimated_delivery_days ? Number(c.estimated_delivery_days) : undefined,
    etd: c.etd,
    codAvailable: c.cod === 1,
  }));
  return {
    ok: true,
    serviceable: couriers.length > 0,
    codAvailable: couriers.some((c) => c.codAvailable),
    prepaidAvailable: couriers.length > 0,
    couriers,
    recommendedCourierId: res.body?.data?.recommended_courier_company_id
      ? String(res.body.data.recommended_courier_company_id)
      : undefined,
    raw: res.body,
  };
}

function trackingUrl(awb: string): string {
  return env.SHIPROCKET_TRACKING_URL_TEMPLATE.replace("{awb}", encodeURIComponent(awb));
}

/** Builds the adhoc-order payload. Exported for tests. */
export function buildAdhocOrder(input: CreateShipmentInput): { payload?: Record<string, unknown>; error?: ShippingError } {
  const email = input.email || env.SHIPPING_FALLBACK_EMAIL;
  if (!email) return { error: PERMANENT("A billing email is required by Shiprocket (set SHIPPING_FALLBACK_EMAIL).", "NO_EMAIL") };
  if (!env.SHIPROCKET_PICKUP_LOCATION) return { error: PERMANENT("SHIPROCKET_PICKUP_LOCATION is not configured.") };
  if (!input.dimensionsCm || !input.weightG) return { error: PERMANENT("Package weight and dimensions are required.") };
  if (input.items.some((i) => !i.sku)) return { error: PERMANENT("Every item needs a SKU.", "NO_SKU") };
  if ((input.currency ?? "INR") !== "INR") return { error: PERMANENT(`Shiprocket domestic orders must be in INR (got ${input.currency}).`, "CURRENCY") };
  if (shiprocketPhone(input.shipTo.phone ?? "").length !== 10) {
    return { error: PERMANENT("The delivery phone number must be a valid 10-digit Indian mobile number.", "BAD_PHONE") };
  }
  if (!/^\d{6}$/.test(input.shipTo.pincode ?? "")) return { error: PERMANENT("The delivery pincode must be 6 digits.", "BAD_PINCODE") };
  if (input.items.some((i) => !(i.quantity > 0) || !((i.unitPrice ?? 0) >= 0))) {
    return { error: PERMANENT("Every item needs a positive quantity and a price.", "BAD_ITEMS") };
  }

  const a = input.shipTo;
  const [first, ...rest] = a.name.trim().split(/\s+/);
  const payload: Record<string, unknown> = {
    order_id: input.orderId,
    order_date: istDateTime(input.orderDate),
    pickup_location: env.SHIPROCKET_PICKUP_LOCATION,
    ...(env.SHIPROCKET_CHANNEL_ID ? { channel_id: env.SHIPROCKET_CHANNEL_ID } : {}),
    billing_customer_name: first,
    billing_last_name: rest.join(" "),
    billing_address: a.line1,
    billing_address_2: a.line2 || "",
    billing_city: a.city.slice(0, 30),
    billing_pincode: a.pincode,
    billing_state: a.state,
    billing_country: a.country || "India",
    billing_email: email,
    billing_phone: shiprocketPhone(a.phone),
    shipping_is_billing: true,
    order_items: input.items.map((i) => ({
      name: i.title,
      sku: i.sku,
      units: i.quantity,
      selling_price: i.unitPrice ?? 0,
      discount: 0,
      tax: "",
      hsn: i.hsn ?? "",
    })),
    payment_method: input.paymentMode === "cod" ? "COD" : "Prepaid",
    shipping_charges: 0,
    total_discount: input.discount ?? 0,
    // "The total is not calculated automatically": the payable amount.
    sub_total: input.declaredValue,
    length: input.dimensionsCm.length,
    breadth: input.dimensionsCm.width,
    height: input.dimensionsCm.height,
    weight: Number((input.weightG / 1000).toFixed(3)),
  };
  return { payload };
}

async function findExisting(externalRef: string): Promise<CreateShipmentResult | null> {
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

async function createShipment(input: CreateShipmentInput): Promise<CreateShipmentResult> {
  const fail = (error: ShippingError, extra: Partial<CreateShipmentResult> = {}): CreateShipmentResult => ({
    ok: false, refNo: input.orderId, raw: extra.raw ?? null, error, ...extra,
  });

  const blocked = bookingBlockedReason();
  if (blocked) return fail(PERMANENT(blocked, "BOOKING_DISABLED"));

  // 1. Serviceability + courier choice — before anything is created.
  const svc = await checkServiceability({
    deliveryPincode: input.shipTo.pincode,
    cod: input.paymentMode === "cod",
    weightG: input.weightG,
    declaredValue: input.declaredValue,
    dimensionsCm: input.dimensionsCm,
  });
  if (!svc.ok) return fail(svc.error ?? TRANSIENT("Serviceability check failed."), { raw: svc.raw });
  const courier = chooseCourier(svc.couriers ?? [], svc.recommendedCourierId, input.paymentMode === "cod");
  if (!courier) {
    return fail(PERMANENT(`No courier can deliver to ${input.shipTo.pincode}${input.paymentMode === "cod" ? " with COD" : ""}.`, "NOT_SERVICEABLE"), { raw: svc.raw });
  }

  // 2. Shiprocket order (unless an earlier attempt already created it).
  let providerOrderId = input.resume?.providerOrderId;
  let providerShipmentId = input.resume?.providerShipmentId;
  if (!providerOrderId || !providerShipmentId) {
    const built = buildAdhocOrder(input);
    if (built.error) return fail(built.error);
    const res = await call<{ order_id?: number; shipment_id?: number; status_code?: number }>({
      method: "POST",
      path: "/v1/external/orders/create/adhoc",
      body: built.payload,
    });
    if (isError(res)) return fail(res.error);
    if (res.status === 422 && /already exist/i.test(describe(res.body))) {
      // Created by an attempt whose reply we never saw: adopt it.
      const existing = await findExisting(input.orderId);
      if (!existing) return fail(TRANSIENT("Shiprocket reports the order exists but it could not be found yet."), { raw: res.body });
      if (existing.waybill) return { ...existing, ok: true, stage: "awb_assigned" };
      providerOrderId = existing.providerOrderId;
      providerShipmentId = existing.providerShipmentId;
    } else if (res.status !== 200 || !res.body?.order_id || !res.body?.shipment_id) {
      return fail(classifyStatus(res.status, res.body), { raw: res.body });
    } else {
      providerOrderId = String(res.body.order_id);
      providerShipmentId = String(res.body.shipment_id);
    }
  }
  const progress = { providerOrderId, providerShipmentId, stage: "order_created" as const };

  // 3. AWB with the chosen courier.
  const awbRes = await call<{ awb_assign_status?: number; response?: { data?: { awb_code?: string; courier_name?: string; courier_company_id?: number } }; message?: string }>({
    method: "POST",
    path: "/v1/external/courier/assign/awb",
    body: { shipment_id: Number(providerShipmentId), courier_id: Number(courier.courierId) },
  });
  if (isError(awbRes)) return fail(awbRes.error, progress);
  const awbData = awbRes.body?.response?.data;
  if (awbRes.status !== 200 || awbRes.body?.awb_assign_status !== 1 || !awbData?.awb_code) {
    // Kept retryable (e.g. low wallet balance clears once topped up — error
    // shape unverified), resuming from the order already created. Auth
    // failures stay permanent.
    const err = classifyStatus(awbRes.status === 200 ? 400 : awbRes.status, awbRes.body);
    return fail(err.code === "AUTH" ? err : { ...err, classification: "transient" }, { ...progress, raw: awbRes.body });
  }
  const waybill = awbData.awb_code;

  // 4. Pickup (separate opt-in, SHIPROCKET_PICKUP_ENABLED) + label, both
  // best-effort: the AWB already makes it a booking, and an operator can
  // request pickup later (POST /api/admin/orders/:id/shipment/pickup).
  const pickup = env.shiprocketPickupEnabled
    ? await requestPickup({ providerShipmentId })
    : { ok: false, raw: "pickup not requested (SHIPROCKET_PICKUP_ENABLED is off)" };
  const pickupOk = pickup.ok;
  const label = await call<{ label_created?: number; label_url?: string }>({ method: "POST", path: "/v1/external/courier/generate/label", body: { shipment_id: [Number(providerShipmentId)] } });
  const labelUrl = !isError(label) && label.body?.label_created === 1 ? label.body.label_url : undefined;

  return {
    ok: true,
    refNo: input.orderId,
    waybill,
    status: pickupOk ? "Pickup Booked" : "AWB Assigned",
    providerOrderId,
    providerShipmentId,
    courierName: awbData.courier_name ?? courier.courierName,
    courierId: String(awbData.courier_company_id ?? courier.courierId),
    trackingUrl: trackingUrl(waybill),
    labelUrl,
    stage: pickupOk ? "booked" : "awb_assigned",
    raw: { awb: awbRes.body, pickup: pickup.raw, label: isError(label) ? label.error : label.body },
  };
}

/**
 * Requests courier pickup for a shipment that already has its AWB (official
 * docs: "Generate Pickup" — one shipment_id per call, AWB must exist).
 * Gated like every other write.
 */
async function requestPickup(ref: ShipmentRef): Promise<{ ok: boolean; scheduledFor?: string; raw: unknown; error?: ShippingError }> {
  const blocked = bookingBlockedReason();
  if (blocked) return { ok: false, raw: null, error: PERMANENT(blocked, "BOOKING_DISABLED") };
  if (!ref.providerShipmentId) return { ok: false, raw: null, error: PERMANENT("No Shiprocket shipment id for this booking.") };
  const res = await call<{ pickup_status?: number; response?: { pickup_scheduled_date?: string }; message?: string }>({
    method: "POST",
    path: "/v1/external/courier/generate/pickup",
    body: { shipment_id: [Number(ref.providerShipmentId)] },
  });
  if (isError(res)) return { ok: false, raw: null, error: res.error };
  if (res.status === 200 && res.body?.pickup_status === 1) {
    return { ok: true, scheduledFor: res.body.response?.pickup_scheduled_date, raw: res.body };
  }
  return { ok: false, raw: res.body, error: classifyStatus(res.status === 200 ? 400 : res.status, res.body) };
}

function cancelOutcomeFrom(status: number, body: unknown): StructuredCancelResult {
  const message = describe(body);
  if (status === 200 || status === 202 || status === 204) return { outcome: "cancelled", message, raw: body };
  if (status === 404 || /not found/i.test(message)) return { outcome: "not_found", message, raw: body };
  if (/picked|shipped|transit|out for delivery|cannot be cancel/i.test(message)) return { outcome: "in_transit", message, raw: body };
  return { outcome: "failed", message: message || `HTTP ${status}`, raw: body };
}

async function cancelBooking(ref: ShipmentRef & { booked: boolean }): Promise<StructuredCancelResult> {
  if (!ref.providerOrderId && !ref.waybill) return { outcome: "not_found", raw: null };
  const blocked = bookingBlockedReason();
  if (blocked) return { outcome: "failed", message: blocked, raw: null };

  // Cancelling the Shiprocket order cancels its shipment when not yet picked up.
  if (ref.providerOrderId) {
    const res = await call({ method: "POST", path: "/v1/external/orders/cancel", body: { ids: [Number(ref.providerOrderId)] } });
    if (isError(res)) return { outcome: "failed", message: res.error.message, raw: null };
    return cancelOutcomeFrom(res.status, res.body);
  }
  // Only an AWB known: asynchronous cancellation ("in progress").
  const res = await call({ method: "POST", path: "/v1/external/orders/cancel/shipment/awbs", body: { awbs: [ref.waybill] } });
  if (isError(res)) return { outcome: "failed", message: res.error.message, raw: null };
  const outcome = cancelOutcomeFrom(res.status, res.body);
  return outcome.outcome === "cancelled" ? { ...outcome, outcome: "cancel_requested" } : outcome;
}

interface SrTrackResponse {
  tracking_data?: {
    track_status?: number;
    shipment_status?: number;
    error?: string;
    shipment_track?: { current_status?: string }[];
    shipment_track_activities?: { date?: string; activity?: string; location?: string; "sr-status"?: string; "sr-status-label"?: string }[];
  };
}

async function trackShipment(input: { waybill: string }): Promise<TrackingResult> {
  const res = await call<SrTrackResponse>({ method: "GET", path: `/v1/external/courier/track/awb/${encodeURIComponent(input.waybill)}` });
  if (isError(res)) return { ok: false, events: [], raw: null, error: res.error };
  if (res.status !== 200) return { ok: false, events: [], raw: res.body, error: classifyStatus(res.status, res.body) };
  const t = res.body?.tracking_data;
  if (!t || t.track_status !== 1) {
    return { ok: false, events: [], raw: res.body, error: TRANSIENT(t?.error || "No tracking data yet.") };
  }
  const events = (t.shipment_track_activities ?? [])
    .map((a) =>
      normalizeShiprocketStatus({ awb: input.waybill, code: a["sr-status"], label: a["sr-status-label"] || a.activity, at: a.date, location: a.location, payload: a }),
    )
    .filter((e): e is NormalizedShipmentEvent => e !== null)
    .sort((x, y) => x.occurredAt.localeCompare(y.occurredAt));
  return { ok: true, events, raw: res.body };
}

/**
 * Re-confirms a status against Shiprocket's tracking API (read-only): true if
 * the shipment's current status code is `code`, or its activity history
 * already contains it. Null when tracking can't be read right now.
 */
export async function confirmShiprocketStatus(awb: string, code: string): Promise<boolean | null> {
  const res = await call<SrTrackResponse>({ method: "GET", path: `/v1/external/courier/track/awb/${encodeURIComponent(awb)}` });
  if (isError(res) || res.status !== 200) return null;
  const t = res.body?.tracking_data;
  if (!t || t.track_status !== 1) return null;
  if (String(t.shipment_status) === code) return true;
  return (t.shipment_track_activities ?? []).some((a) => String(a["sr-status"]) === code);
}

/** Tracking webhook payload (official docs, "Webhooks"). */
export interface ShiprocketWebhookBody {
  awb?: string;
  current_status?: string;
  current_status_id?: number;
  shipment_status?: string;
  shipment_status_id?: number;
  current_timestamp?: string;
  order_id?: string;
  sr_order_id?: number;
  scans?: { date?: string; activity?: string; location?: string; "sr-status"?: string; "sr-status-label"?: string }[];
}

export function parseShiprocketWebhook(body: unknown): NormalizedShipmentEvent | null {
  const b = body as ShiprocketWebhookBody;
  return normalizeShiprocketStatus({
    awb: String(b?.awb ?? ""),
    code: b?.shipment_status_id ?? b?.current_status_id,
    label: b?.shipment_status ?? b?.current_status,
    at: b?.current_timestamp,
    location: b?.scans?.at(-1)?.location,
    payload: body,
  });
}

export const shiprocketProvider: ShippingProvider = {
  name: "shiprocket",
  createShipment,
  async cancelShipment(input) {
    const r = await cancelBooking({ waybill: input.waybill, booked: true });
    const ok = r.outcome === "cancelled" || r.outcome === "cancel_requested";
    return { ok, raw: r.raw, error: ok ? undefined : PERMANENT(r.message ?? r.outcome) };
  },
  cancelBooking,
  trackShipment,
  async generateLabel() {
    return { ok: false, error: PERMANENT("Labels are generated during booking (shipments.label_url).") };
  },
  checkServiceability,
  findExisting,
  requestPickup,
  trackingUrl,
  normalizeStatus: parseShiprocketWebhook,
};
