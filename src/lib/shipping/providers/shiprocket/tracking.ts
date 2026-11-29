import type { NormalizedShipmentEvent, TrackingResult } from "../../provider.js";
import { call, classifyStatus, isError, TRANSIENT } from "./common.js";
import { normalizeShiprocketStatus } from "./status-map.js";

/** Tracking: AWB tracking API and the tracking webhook. */

interface SrTrackResponse {
  tracking_data?: {
    track_status?: number;
    shipment_status?: number;
    error?: string;
    track_url?: string;
    shipment_track?: { current_status?: string; courier_name?: string }[];
    shipment_track_activities?: { date?: string; activity?: string; location?: string; "sr-status"?: string; "sr-status-label"?: string }[];
  };
}

/** GET /v1/external/courier/track/awb/{awb} — read-only, oldest event first. */
export async function trackShipment(input: { waybill: string }): Promise<TrackingResult> {
  const res = await call<SrTrackResponse>({ method: "GET", path: `/v1/external/courier/track/awb/${encodeURIComponent(input.waybill)}` });
  if (isError(res)) return { ok: false, events: [], raw: null, error: res.error };
  if (res.status !== 200) return { ok: false, events: [], raw: res.body, error: classifyStatus(res.status, res.body) };
  const t = res.body?.tracking_data;
  if (!t || t.track_status !== 1) {
    return { ok: false, events: [], raw: res.body, error: TRANSIENT(t?.error || "No tracking data yet.") };
  }
  const events = (t.shipment_track_activities ?? [])
    .map((a) =>
      normalizeShiprocketStatus({ awb: input.waybill, code: a["sr-status"], label: a["sr-status-label"] || a.activity, at: a.date, location: a.location, remark: a.activity, payload: a }),
    )
    .filter((e): e is NormalizedShipmentEvent => e !== null)
    .sort((x, y) => x.occurredAt.localeCompare(y.occurredAt));
  return { ok: true, events, raw: res.body };
}

/**
 * Re-confirms a status against the tracking API (read-only): true if the
 * shipment's current status code is `code`, or its activity history already
 * contains it. Null when tracking can't be read right now.
 */
export async function confirmShiprocketStatus(awb: string, code: string): Promise<boolean | null> {
  const res = await call<SrTrackResponse>({ method: "GET", path: `/v1/external/courier/track/awb/${encodeURIComponent(awb)}` });
  if (isError(res) || res.status !== 200) return null;
  const t = res.body?.tracking_data;
  if (!t || t.track_status !== 1) return null;
  if (String(t.shipment_status) === code) return true;
  return (t.shipment_track_activities ?? []).some((a) => String(a["sr-status"]) === code);
}

/** Tracking webhook payload (official docs, "Webhooks" sample body). */
export interface ShiprocketWebhookBody {
  awb?: string;
  courier_name?: string;
  current_status?: string;
  current_status_id?: number;
  shipment_status?: string;
  shipment_status_id?: number;
  current_timestamp?: string;
  order_id?: string;
  sr_order_id?: number;
  scans?: { date?: string; activity?: string; location?: string; "sr-status"?: string; "sr-status-label"?: string }[];
}

/**
 * One webhook → one normalized event. Uses shipment_status_id (the docs'
 * sample carries both it and current_status_id; shipment_status_id is the
 * code in the published status list); the location is the latest scan's.
 */
export function parseShiprocketWebhook(body: unknown): NormalizedShipmentEvent | null {
  const b = body as ShiprocketWebhookBody;
  if (!b || typeof b !== "object") return null;
  const lastScan = b.scans?.at(-1);
  return normalizeShiprocketStatus({
    awb: String(b.awb ?? ""),
    code: b.shipment_status_id ?? b.current_status_id,
    label: b.shipment_status ?? b.current_status,
    at: b.current_timestamp,
    location: lastScan?.location,
    remark: lastScan?.activity,
    payload: body,
  });
}
