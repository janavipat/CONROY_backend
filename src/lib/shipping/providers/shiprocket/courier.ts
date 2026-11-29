import { env } from "../../../../config/env.js";
import type { CourierOption, PickupResult, ServiceabilityQuery, ServiceabilityResult, ShipmentRef, ShippingError } from "../../provider.js";
import { gramsToKg } from "../../package.js";
import { bookingBlockedReason, call, classifyStatus, isError, PERMANENT } from "./common.js";
import { shiprocketTimeToIso } from "./status-map.js";

/** Courier operations: serviceability + courier choice, AWB, pickup. */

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

/**
 * GET /v1/external/courier/serviceability/ — which couriers deliver from the
 * pickup PIN code to the customer's, with rates. Read-only. Always sent the
 * real parcel weight (and dimensions when known): the quote depends on them.
 */
export async function checkServiceability(query: ServiceabilityQuery): Promise<ServiceabilityResult> {
  const empty = { ok: false, serviceable: false, codAvailable: false, prepaidAvailable: false };
  if (!env.SHIPROCKET_PICKUP_PINCODE) {
    return { ...empty, raw: null, error: PERMANENT("No pickup PIN code is configured (SHIPROCKET_PICKUP_PINCODE).") };
  }
  if (!(query.weightG > 0)) return { ...empty, raw: null, error: PERMANENT("A parcel weight is required to check serviceability.") };
  const res = await call<{ status?: number; message?: string; data?: { available_courier_companies?: SrCourier[]; recommended_courier_company_id?: number } }>({
    method: "GET",
    path: "/v1/external/courier/serviceability/",
    query: {
      pickup_postcode: env.SHIPROCKET_PICKUP_PINCODE,
      delivery_postcode: query.deliveryPincode,
      cod: query.cod ? 1 : 0,
      weight: gramsToKg(query.weightG).toFixed(3),
      declared_value: query.declaredValue,
      length: query.dimensionsCm?.length,
      breadth: query.dimensionsCm?.breadth,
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

export interface AwbResult {
  ok: boolean;
  awb?: string;
  courierName?: string;
  courierId?: string;
  appliedWeightKg?: number;
  raw: unknown;
  error?: ShippingError;
}

/** POST /v1/external/courier/assign/awb — assigns the AWB with the chosen courier. */
export async function assignAwb(providerShipmentId: string, courierId: string): Promise<AwbResult> {
  const blocked = bookingBlockedReason();
  if (blocked) return { ok: false, raw: null, error: PERMANENT(blocked, "BOOKING_DISABLED") };
  const res = await call<{ awb_assign_status?: number; response?: { data?: { awb_code?: string; courier_name?: string; courier_company_id?: number; applied_weight?: number } }; message?: string }>({
    method: "POST",
    path: "/v1/external/courier/assign/awb",
    body: { shipment_id: Number(providerShipmentId), courier_id: Number(courierId) },
  });
  if (isError(res)) return { ok: false, raw: null, error: res.error };
  const data = res.body?.response?.data;
  if (res.status !== 200 || res.body?.awb_assign_status !== 1 || !data?.awb_code) {
    // Kept retryable (e.g. a low wallet balance clears once topped up),
    // resuming from the order already created. Auth failures stay permanent.
    const err = classifyStatus(res.status === 200 ? 400 : res.status, res.body);
    return { ok: false, raw: res.body, error: err.code === "AUTH" ? err : { ...err, classification: "transient" } };
  }
  return {
    ok: true,
    awb: data.awb_code,
    courierName: data.courier_name,
    courierId: data.courier_company_id !== undefined ? String(data.courier_company_id) : undefined,
    appliedWeightKg: typeof data.applied_weight === "number" ? data.applied_weight : undefined,
    raw: res.body,
  };
}

/**
 * POST /v1/external/courier/generate/pickup — requests courier pickup for a
 * shipment that already has its AWB (docs: one shipment_id per call). The
 * manifest is generated after this succeeds.
 */
export async function requestPickup(ref: ShipmentRef): Promise<PickupResult> {
  const blocked = bookingBlockedReason();
  if (blocked) return { ok: false, raw: null, error: PERMANENT(blocked, "BOOKING_DISABLED") };
  if (!ref.providerShipmentId) return { ok: false, raw: null, error: PERMANENT("No Shiprocket shipment id for this booking.") };
  const res = await call<{ pickup_status?: number; response?: { pickup_scheduled_date?: string; pickup_token_number?: string }; message?: string }>({
    method: "POST",
    path: "/v1/external/courier/generate/pickup",
    body: { shipment_id: [Number(ref.providerShipmentId)] },
  });
  if (isError(res)) return { ok: false, raw: null, error: res.error };
  if (res.status === 200 && res.body?.pickup_status === 1) {
    // Shiprocket's date is India time with no zone ("2021-12-10 12:39:54");
    // stored as an instant so it isn't read as UTC.
    const when = res.body.response?.pickup_scheduled_date;
    return { ok: true, scheduledFor: shiprocketTimeToIso(when) ?? undefined, token: res.body.response?.pickup_token_number, raw: res.body };
  }
  return { ok: false, raw: res.body, error: classifyStatus(res.status === 200 ? 400 : res.status, res.body) };
}
