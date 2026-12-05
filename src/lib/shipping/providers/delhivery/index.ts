import { env } from "../../../../config/env.js";
import { delhiveryConfigured } from "./client.js";
import { createShipment, cancelShipment } from "./manifest.js";
import { trackShipment, checkServiceability } from "./tracking.js";
import { generateLabel } from "./labels.js";
import { normalizeStatus } from "./status-map.js";
import type {
  CreateShipmentInput,
  CreateShipmentResult,
  DocumentResult,
  NormalizedShipmentEvent,
  PickupResult,
  ServiceabilityQuery,
  ShipmentRef,
  ShippingError,
  ShippingProvider,
  StructuredCancelResult,
} from "../../provider.js";
import type { CreateShipmentInput as DelhiveryCreateInput } from "./types.js";

export { delhiveryConfigured, cancelShipment };

/**
 * Delhivery — production's courier, unchanged.
 *
 * client.ts, errors.ts, labels.ts, manifest.ts, status-map.ts and tracking.ts
 * are production's files (origin/main) verbatim; only the type-import line of
 * labels.ts and manifest.ts points at ./types.ts. This adapter maps the shared
 * ShippingProvider interface onto them WITHOUT adding any Delhivery call that
 * production doesn't make:
 *
 *   createShipment  → one POST /api/cmu/create.json, as production (stage "booked")
 *   cancelBooking   → production's cancel (POST /api/p/edit, then its tracking
 *                     read-back), with stopShipments.ts's old decision logic
 *   trackShipment   → GET /api/v1/packages/json/, as production
 *   findExisting    → null, no call: production never looks a booking up by
 *                     reference before creating
 *   requestPickup / generateManifest → "not applicable", no call: production's
 *                     Delhivery flow has neither step (booking is one call)
 */

const NOT_APPLICABLE_CODE = "NOT_APPLICABLE";

function notApplicable(what: string): ShippingError {
  return {
    message: `${what} is not part of the Delhivery flow — a Delhivery booking is complete when the waybill is issued. Manage pickups in the Delhivery panel.`,
    classification: "permanent",
    code: NOT_APPLICABLE_CODE,
  };
}

/** True for the adapter's "this step doesn't exist for Delhivery" result. */
export function isNotApplicable(error: ShippingError | undefined): boolean {
  return error?.code === NOT_APPLICABLE_CODE;
}

/**
 * The shared input → production's Delhivery input. Values are exactly what
 * production's createShipmentForOrder passed (origin/main
 * services/shipping/createShipment.ts): declaredValue = subtotal − discount,
 * codAmount = declaredValue for COD, items as title + quantity, the total
 * weight, and NO dimensions (production never sent any).
 */
export function toDelhiveryInput(input: CreateShipmentInput): DelhiveryCreateInput {
  const isCod = input.paymentMode === "cod";
  const declaredValue = input.payable;
  return {
    orderId: input.orderId,
    shipTo: input.shipTo,
    paymentMode: isCod ? "cod" : "prepaid",
    codAmount: isCod ? declaredValue : undefined,
    items: input.items.map((i) => ({ title: i.title, quantity: i.quantity })),
    declaredValue,
    weightG: input.weightG,
  };
}

/**
 * Turns Delhivery's cancel reply into an outcome. This is the decision logic
 * production's stopShipments.ts applied (origin/main), moved here unchanged:
 *   in transit                         → blocked 409       (in_transit)
 *   booked, not unknown, not cancelled → blocked 503       (failed)
 *   anything else                      → stopped           (cancelled / not_found)
 */
export function classifyDelhiveryCancel(
  result: { ok: boolean; raw: unknown; error?: { message: string } },
  booked: boolean,
): StructuredCancelResult {
  if (result.ok) return { outcome: "cancelled", raw: result.raw };

  /*
   * cancelShipment reports every non-Success as "permanent", which means
   * "do not retry" — not "the parcel has been collected". Treating the two
   * as the same told customers the courier had their order whenever
   * Delhivery replied anything other than Success, including for a waybill
   * it had never heard of.
   */
  const says = (result.error?.message ?? "").toLowerCase();
  const unknownWaybill =
    says.includes("not found") ||
    says.includes("does not exist") ||
    says.includes("no waybill") ||
    says.includes("invalid waybill");
  const alreadyCancelled = says.includes("already") && says.includes("cancel");
  const inTransit =
    says.includes("picked") ||
    says.includes("transit") ||
    says.includes("dispatched") ||
    says.includes("out for delivery");

  // The one case where the parcel really is gone.
  if (inTransit) return { outcome: "in_transit", message: result.error?.message, raw: result.raw };
  // Anything else is unresolved while a live shipment could still go out.
  if (booked && !unknownWaybill && !alreadyCancelled) return { outcome: "failed", message: result.error?.message, raw: result.raw };
  // A waybill Delhivery does not recognise, one it has already cancelled, or a
  // row it never acknowledged: nothing is going to be collected.
  return { outcome: alreadyCancelled ? "cancelled" : "not_found", message: result.error?.message, raw: result.raw };
}

async function cancelBooking(ref: ShipmentRef & { booked: boolean }): Promise<StructuredCancelResult> {
  // Production skipped a row without a waybill before calling Delhivery.
  if (!ref.waybill) return { outcome: "not_found", raw: null };
  const waybill = ref.waybill;
  const cancelled = await cancelShipment({ waybill });
  if (!cancelled.ok) {
    const detail = cancelled.error?.message ?? "";
    // Production's log line, word for word: the raw body is the only way to
    // tell these cases apart after the fact, so it is logged in full.
    console.warn(
      `Delhivery cancel failed for order ${ref.externalRef ?? ""} (waybill ${waybill}): ${detail}`,
      JSON.stringify(cancelled.raw),
    );
  }
  return classifyDelhiveryCancel(cancelled, ref.booked);
}

async function label(ref: ShipmentRef): Promise<DocumentResult> {
  if (!ref.waybill) return { ok: false, error: { message: "No waybill for this shipment.", classification: "permanent" } };
  const res = await generateLabel({ waybill: ref.waybill });
  return res.ok ? { ok: true, url: res.labelUrl, raw: res.raw } : { ok: false, raw: res.raw, error: res.error };
}

export const delhiveryProvider: ShippingProvider = {
  name: "delhivery",
  async createShipment(input: CreateShipmentInput): Promise<CreateShipmentResult> {
    const result = await createShipment(toDelhiveryInput(input));
    return result.ok ? { ...result, stage: "booked" } : result;
  },
  cancelBooking,
  trackShipment,
  generateLabel: label,
  async generateManifest(): Promise<DocumentResult> {
    return { ok: false, error: notApplicable("A pickup manifest") };
  },
  async requestPickup(): Promise<PickupResult> {
    return { ok: false, raw: null, error: notApplicable("Requesting pickup") };
  },
  checkServiceability: (query: ServiceabilityQuery) => checkServiceability(query.deliveryPincode),
  async findExisting(): Promise<CreateShipmentResult | null> {
    return null;
  },
  trackingUrl: (waybill) => env.DELHIVERY_TRACKING_URL_TEMPLATE.replace("{awb}", encodeURIComponent(waybill)),
  normalizeStatus(raw: unknown): NormalizedShipmentEvent | null {
    const r = raw as { AWB?: string; waybill?: string };
    const waybill = r?.AWB ?? r?.waybill;
    if (!waybill) return null;
    return normalizeStatus(waybill, raw);
  },
};
