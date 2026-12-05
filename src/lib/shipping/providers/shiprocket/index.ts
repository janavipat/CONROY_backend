import type { CreateShipmentInput, CreateShipmentResult, ShippingProvider } from "../../provider.js";
import { env } from "../../../../config/env.js";
import { orderCreateBlockedReason, orderOnlyMode, PERMANENT, TRANSIENT, trackingUrl } from "./common.js";
import { buildShiprocketOrder } from "./payload.js";
import { assignAwb, checkServiceability, chooseCourier, requestPickup } from "./courier.js";
import { cancelBooking, createOrder, findExisting } from "./orders.js";
import { generateLabel, generateManifest } from "./documents.js";
import { parseShiprocketWebhook, trackShipment } from "./tracking.js";

export { buildShiprocketOrder, shiprocketPhone } from "./payload.js";
export { chooseCourier } from "./courier.js";
export { confirmShiprocketStatus, parseShiprocketWebhook } from "./tracking.js";
export { bookingBlockedReason, orderOnlyMode } from "./common.js";
export { getOrder } from "./orders.js";

/**
 * Shiprocket — the default courier for NEW shipments (SHIPPING_PROVIDER_DEFAULT,
 * default shiprocket); Delhivery keeps its own shipments. Only shipments whose
 * row says provider = 'shiprocket' ever reach this module (lib/shipping/registry.ts).
 * There is no fallback: a Shiprocket failure is never retried with Delhivery.
 *
 * Booking follows the documented sequence, one API call per step:
 *   1. payload built + validated locally (nothing invalid is ever sent)
 *   2. serviceability → courier choice (SHIPROCKET_COURIER_POLICY)
 *   3. create order            POST /orders/create/adhoc
 *   4. assign AWB              POST /courier/assign/awb
 *   5. label                   POST /courier/generate/label
 *   6. pickup, then manifest   POST /courier/generate/pickup, /manifests/generate
 * Creating the order does not by itself assign an AWB, book pickup or make a
 * label — each is its own call.
 *
 * A failure part-way returns the progress made (Shiprocket order/shipment
 * ids, stage) and the next attempt resumes from it, so a retry never creates
 * a second Shiprocket order. Label, pickup and manifest are best-effort once
 * the AWB exists: the AWB is what makes it a booking, and each can be retried
 * from the admin panel.
 *
 * Safety (config/env.ts): SHIPROCKET_MODE=mock by default — an in-process fake,
 * never the network. Live calls need explicit approval outside production, and
 * any real booking additionally needs SHIPROCKET_LIVE_BOOKING_ENABLED=true.
 */
async function createShipment(input: CreateShipmentInput): Promise<CreateShipmentResult> {
  const fail = (error: CreateShipmentResult["error"], extra: Partial<CreateShipmentResult> = {}): CreateShipmentResult => ({
    ok: false, refNo: input.orderId, raw: extra.raw ?? null, error, ...extra,
  });

  const blocked = orderCreateBlockedReason();
  if (blocked) return fail(PERMANENT(blocked, "BOOKING_DISABLED"));

  // 1. The payload, validated before any call — also on a resumed attempt, so
  // the order's data is re-checked every time it is about to be sent.
  const built = buildShiprocketOrder(input);
  if (!built.ok) return fail(PERMANENT(built.errors.join(" "), "INVALID_ORDER"));

  // 2. Serviceability + courier choice — before anything is created.
  const cod = input.paymentMode === "cod";
  const svc = await checkServiceability({
    deliveryPincode: input.shipTo.pincode,
    cod,
    weightG: input.weightG,
    declaredValue: input.payable,
    dimensionsCm: input.dimensionsCm,
  });
  if (!svc.ok) return fail(svc.error ?? TRANSIENT("Serviceability check failed."), { raw: svc.raw });
  const courier = input.courierId
    ? chooseCourier(svc.couriers ?? [], svc.recommendedCourierId, cod, "fixed", input.courierId)
    : chooseCourier(svc.couriers ?? [], svc.recommendedCourierId, cod);
  if (!courier) {
    if (input.courierId) {
      return fail(
        PERMANENT(`The chosen courier (#${input.courierId}) can't deliver this parcel to ${input.shipTo.pincode}${cod ? " with cash on delivery" : ""}. Pick another courier.`, "COURIER_UNAVAILABLE"),
        { raw: svc.raw },
      );
    }
    return fail(PERMANENT(`No courier can deliver to ${input.shipTo.pincode}${cod ? " with cash on delivery" : ""}.`, "NOT_SERVICEABLE"), { raw: svc.raw });
  }

  // 3. The Shiprocket order (unless an earlier attempt already created it).
  let providerOrderId = input.resume?.providerOrderId;
  let providerShipmentId = input.resume?.providerShipmentId;
  if (!providerOrderId || !providerShipmentId) {
    const created = await createOrder(built.payload);
    if (!created.ok) return fail(created.error, { raw: created.raw });
    if (created.adopted?.waybill) return { ...created.adopted, ok: true, stage: "awb_assigned", shippingCharge: courier.rate };
    providerOrderId = created.providerOrderId;
    providerShipmentId = created.providerShipmentId;
  }
  const progress = { providerOrderId, providerShipmentId, stage: "order_created" as const };

  // Order-only mode (booking off, order creation on) — CONROY's production
  // setting: the Shiprocket order record is the goal, and it now exists. That
  // is a SUCCESS, not a failure; nothing after it runs: no AWB, courier,
  // label, pickup or manifest (each is refused further down the stack too).
  // A retry finds this order (findExisting / resume) and stops here again.
  if (orderOnlyMode() || input.stopAfterOrder) {
    return {
      ok: true,
      refNo: input.orderId,
      ...progress,
      status: "Shiprocket Order Created",
      shippingCharge: courier.rate,
      raw: { order_only: true, provider_order_id: providerOrderId, provider_shipment_id: providerShipmentId },
    };
  }

  // 4. AWB with the chosen courier.
  const awb = await assignAwb(providerShipmentId!, courier.courierId);
  if (!awb.ok || !awb.awb) return fail(awb.error, { ...progress, raw: awb.raw });
  const ref = { waybill: awb.awb, providerOrderId, providerShipmentId };

  // 5. Label. 6. Pickup, then the manifest (docs: after pickup succeeds).
  const label = await generateLabel(ref);
  const pickup = env.shiprocketPickupEnabled
    ? await requestPickup(ref)
    : { ok: false as const, raw: "pickup not requested (SHIPROCKET_PICKUP_ENABLED is off)", error: undefined };
  const manifest = pickup.ok ? await generateManifest(ref) : { ok: false, url: undefined, raw: undefined };

  return {
    ok: true,
    refNo: input.orderId,
    waybill: awb.awb,
    status: pickup.ok ? "Pickup Booked" : "AWB Assigned",
    providerOrderId,
    providerShipmentId,
    courierName: awb.courierName ?? courier.courierName,
    courierId: awb.courierId ?? courier.courierId,
    trackingUrl: trackingUrl(awb.awb),
    labelUrl: label.ok ? label.url : undefined,
    manifestUrl: manifest.ok ? manifest.url : undefined,
    shippingCharge: courier.rate,
    appliedWeightKg: awb.appliedWeightKg,
    pickupStatus: pickup.ok ? "requested" : env.shiprocketPickupEnabled ? "failed" : "not_requested",
    pickupScheduledFor: pickup.ok ? pickup.scheduledFor : undefined,
    pickupToken: pickup.ok ? pickup.token : undefined,
    stage: pickup.ok ? "booked" : "awb_assigned",
    raw: {
      serviceability: { recommended: svc.recommendedCourierId, chosen: courier },
      awb: awb.raw,
      label: label.ok ? label.raw : label.error,
      pickup: pickup.raw,
      manifest: manifest.ok ? manifest.raw : undefined,
    },
  };
}

export const shiprocketProvider: ShippingProvider = {
  name: "shiprocket",
  createShipment,
  cancelBooking,
  trackShipment,
  generateLabel,
  generateManifest,
  requestPickup,
  checkServiceability,
  findExisting,
  trackingUrl,
  normalizeStatus: parseShiprocketWebhook,
};
