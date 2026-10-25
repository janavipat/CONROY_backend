import { env } from "../../../../config/env.js";
import { delhiveryConfigured, delhiveryGet } from "./client.js";
import { createShipment, cancelShipment } from "./manifest.js";
import { trackShipment, checkServiceability } from "./tracking.js";
import { generateLabel } from "./labels.js";
import { normalizeStatus } from "./status-map.js";
import type {
  CreateShipmentResult,
  NormalizedShipmentEvent,
  ServiceabilityQuery,
  ShipmentRef,
  ShippingProvider,
  StructuredCancelResult,
} from "../../provider.js";

export { delhiveryConfigured };

/**
 * Turns Delhivery's cancel reply into an outcome. This is the exact decision
 * logic that used to live in stopShipments.ts — moved, not changed, so
 * Delhivery cancellations behave as before.
 */
export function classifyDelhiveryCancel(
  result: { ok: boolean; raw: unknown; error?: { message: string } },
  booked: boolean,
): StructuredCancelResult {
  if (result.ok) return { outcome: "cancelled", raw: result.raw };

  /*
   * cancelShipment reports every non-Success as "permanent", which means
   * "do not retry" — not "the parcel has been collected". The wording is the
   * only signal Delhivery gives, so it's interpreted here, in the adapter.
   */
  const says = (result.error?.message ?? "").toLowerCase();
  const unknownWaybill =
    says.includes("not found") || says.includes("does not exist") || says.includes("no waybill") || says.includes("invalid waybill");
  const alreadyCancelled = says.includes("already") && says.includes("cancel");
  const inTransit =
    says.includes("picked") || says.includes("transit") || says.includes("dispatched") || says.includes("out for delivery");

  if (inTransit) return { outcome: "in_transit", message: result.error?.message, raw: result.raw };
  if (alreadyCancelled) return { outcome: "cancelled", message: result.error?.message, raw: result.raw };
  if (booked && !unknownWaybill) return { outcome: "failed", message: result.error?.message, raw: result.raw };
  // Unknown waybill, or a row Delhivery never acknowledged: nothing to collect.
  return { outcome: "not_found", message: result.error?.message, raw: result.raw };
}

interface DelhiveryRefLookup {
  ShipmentData?: { Shipment?: { AWB?: string; ReferenceNo?: string; Status?: { Status?: string } } }[];
}

/**
 * Best-effort lookup of a shipment Delhivery already has for our order id
 * (tracking API with ref_ids). The field names are NOT verified against this
 * account: anything but an exact ReferenceNo match counts as "not found",
 * which is today's behaviour (create).
 */
async function findExisting(externalRef: string): Promise<CreateShipmentResult | null> {
  const res = await delhiveryGet<DelhiveryRefLookup>("/api/v1/packages/json/", { ref_ids: externalRef });
  if (!res.ok) return null;
  const match = res.body?.ShipmentData?.map((d) => d.Shipment).find(
    (s) => s?.AWB && s.ReferenceNo === externalRef && !/cancel/i.test(s.Status?.Status ?? ""),
  );
  if (!match?.AWB) return null;
  return { ok: true, refNo: externalRef, waybill: match.AWB, status: match.Status?.Status, raw: res.body, stage: "booked" };
}

export const delhiveryProvider: ShippingProvider = {
  name: "delhivery",
  createShipment: async (input) => {
    // Delhivery's payload is deliberately unchanged: it never received
    // package dimensions before, so they are not added now.
    const result = await createShipment({ ...input, dimensionsCm: undefined });
    return result.ok ? { ...result, stage: "booked" } : result;
  },
  cancelShipment,
  async cancelBooking(ref: ShipmentRef & { booked: boolean }) {
    if (!ref.waybill) return { outcome: "not_found", raw: null };
    const result = await cancelShipment({ waybill: ref.waybill });
    if (!result.ok) {
      // Logged in full: the raw body is the only way to tell cases apart later.
      console.warn(`Delhivery cancel failed (waybill ${ref.waybill}): ${result.error?.message ?? ""}`, JSON.stringify(result.raw));
    }
    return classifyDelhiveryCancel(result, ref.booked);
  },
  trackShipment,
  generateLabel,
  checkServiceability: (query: ServiceabilityQuery) => checkServiceability(query.deliveryPincode),
  findExisting,
  trackingUrl: (waybill) => env.DELHIVERY_TRACKING_URL_TEMPLATE.replace("{awb}", encodeURIComponent(waybill)),
  normalizeStatus(raw: unknown): NormalizedShipmentEvent | null {
    const r = raw as { AWB?: string; waybill?: string };
    const waybill = r?.AWB ?? r?.waybill;
    if (!waybill) return null;
    return normalizeStatus(waybill, raw);
  },
};
