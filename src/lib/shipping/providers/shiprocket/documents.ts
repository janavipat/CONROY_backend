import type { DocumentResult, ShipmentRef } from "../../provider.js";
import { bookingBlockedReason, call, classifyStatus, isError, PERMANENT } from "./common.js";

/** Shipping documents: label and pickup manifest. */

/**
 * POST /v1/external/courier/generate/label — the shipping label PDF.
 * Docs: "The AWB must be assigned to the shipment"; shipment_id is an array.
 */
export async function generateLabel(ref: ShipmentRef): Promise<DocumentResult> {
  const blocked = bookingBlockedReason();
  if (blocked) return { ok: false, error: PERMANENT(blocked, "BOOKING_DISABLED") };
  if (!ref.providerShipmentId) return { ok: false, error: PERMANENT("No Shiprocket shipment id for this booking.") };
  const res = await call<{ label_created?: number; label_url?: string; not_created?: unknown[] }>({
    method: "POST",
    path: "/v1/external/courier/generate/label",
    body: { shipment_id: [Number(ref.providerShipmentId)] },
  });
  if (isError(res)) return { ok: false, error: res.error };
  if (res.status === 200 && res.body?.label_created === 1 && res.body.label_url) return { ok: true, url: res.body.label_url, raw: res.body };
  return { ok: false, raw: res.body, error: classifyStatus(res.status === 200 ? 400 : res.status, res.body) };
}

/**
 * POST /v1/external/manifests/generate — the pickup manifest. Docs: "AWB must
 * be assigned and pickup requested on the shipment id to generate manifest".
 * A shipment already manifested is answered 400 with
 * already_manifested_shipment_ids; that is fetched with "Print Manifest".
 */
export async function generateManifest(ref: ShipmentRef): Promise<DocumentResult> {
  const blocked = bookingBlockedReason();
  if (blocked) return { ok: false, error: PERMANENT(blocked, "BOOKING_DISABLED") };
  if (!ref.providerShipmentId) return { ok: false, error: PERMANENT("No Shiprocket shipment id for this booking.") };
  const res = await call<{ status?: number; manifest_url?: string; already_manifested_shipment_ids?: number[] }>({
    method: "POST",
    path: "/v1/external/manifests/generate",
    body: { shipment_id: [Number(ref.providerShipmentId)] },
  });
  if (isError(res)) return { ok: false, error: res.error };
  if (res.status === 200 && res.body?.manifest_url) return { ok: true, url: res.body.manifest_url, raw: res.body };
  if (res.body?.already_manifested_shipment_ids?.length && ref.providerOrderId) {
    const printed = await call<{ manifest_url?: string }>({
      method: "POST",
      path: "/v1/external/manifests/print",
      body: { order_ids: [Number(ref.providerOrderId)] },
    });
    if (!isError(printed) && printed.status === 200 && printed.body?.manifest_url) return { ok: true, url: printed.body.manifest_url, raw: printed.body };
  }
  return { ok: false, raw: res.body, error: classifyStatus(res.status === 200 ? 400 : res.status, res.body) };
}
