import type { NormalizedShipmentEvent, TrackingMilestone } from "../../provider.js";

/**
 * Shiprocket shipment status ids (official docs, "Shipment status codes") →
 * this project's fulfillment_status + monotonic rank, the scale applyScan
 * uses for every shipment:
 *   1 Manifested · 2 Shipped · 3 Out For Delivery / Attempt Failed / Returning
 *   4 Delivered / Returned / Cancelled · 0 recorded only, never applied
 *
 * Lost / Damaged / Destroyed / Untraceable are recorded at rank 0 (not
 * auto-"Cancelled"), because telling a customer their order is cancelled when
 * the courier lost it is wrong — those need a person. NOT verified against a
 * live Shiprocket shipment.
 */
const BY_CODE: Record<number, { internalStatus: string; rank: number }> = {
  1: { internalStatus: "Manifested", rank: 1 }, // AWB Assigned
  2: { internalStatus: "Manifested", rank: 1 }, // Label Generated
  3: { internalStatus: "Manifested", rank: 1 }, // Pickup Scheduled
  4: { internalStatus: "Manifested", rank: 1 }, // Pickup Queued
  5: { internalStatus: "Manifested", rank: 1 }, // Manifest Generated
  13: { internalStatus: "Manifested", rank: 1 }, // Pickup Error
  15: { internalStatus: "Manifested", rank: 1 }, // Pickup Rescheduled
  19: { internalStatus: "Manifested", rank: 1 }, // Out For Pickup
  20: { internalStatus: "Manifested", rank: 1 }, // Pickup Exception
  27: { internalStatus: "Manifested", rank: 1 }, // Pickup Booked
  6: { internalStatus: "Shipped", rank: 2 }, // Shipped
  18: { internalStatus: "Shipped", rank: 2 }, // In Transit
  22: { internalStatus: "Shipped", rank: 2 }, // Delayed
  38: { internalStatus: "Shipped", rank: 2 }, // Reached Destination Hub
  39: { internalStatus: "Shipped", rank: 2 }, // Misrouted
  42: { internalStatus: "Shipped", rank: 2 }, // Picked Up
  48: { internalStatus: "Shipped", rank: 2 }, // Reached Warehouse
  17: { internalStatus: "Out For Delivery", rank: 3 },
  21: { internalStatus: "Attempt Failed", rank: 3 }, // Undelivered (NDR)
  36: { internalStatus: "Attempt Failed", rank: 3 }, // "UNDELIVERED" in the NDR sample (not in the code list)
  77: { internalStatus: "Attempt Failed", rank: 3 }, // Issue Related to the Recipient
  9: { internalStatus: "Returning", rank: 3 }, // RTO Initiated
  14: { internalStatus: "Returning", rank: 3 }, // RTO Acknowledged
  40: { internalStatus: "Returning", rank: 3 }, // RTO NDR
  41: { internalStatus: "Returning", rank: 3 }, // RTO OFD
  46: { internalStatus: "Returning", rank: 3 }, // RTO In Transit
  75: { internalStatus: "Returning", rank: 3 }, // RTO_LOCK
  78: { internalStatus: "Returning", rank: 3 }, // Reached Back at Seller City
  7: { internalStatus: "Delivered", rank: 4 },
  26: { internalStatus: "Delivered", rank: 4 }, // Fulfilled
  10: { internalStatus: "Returned", rank: 4 }, // RTO Delivered
  8: { internalStatus: "Cancelled", rank: 4 },
  45: { internalStatus: "Cancelled", rank: 4 }, // Cancelled Before Dispatched
};

/** Statuses that end a shipment or move money — re-confirmed before applying. */
export const SHIPROCKET_TERMINAL_STATUSES = new Set(["Delivered", "Returned", "Cancelled"]);

/** Shiprocket timestamps are IST: "23 05 2023 11:43:52" or "2023-05-23 11:43:52". */
export function shiprocketTimeToIso(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const v = value.trim();
  let m = v.match(/^(\d{2})\s(\d{2})\s(\d{4})\s(\d{2}):(\d{2}):(\d{2})$/);
  if (m) return new Date(`${m[3]}-${m[2]}-${m[1]}T${m[4]}:${m[5]}:${m[6]}+05:30`).toISOString();
  m = v.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (m) return new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6] ?? "00"}+05:30`).toISOString();
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

/**
 * The customer-facing tracking moment a status code represents. Only codes
 * that unambiguously mean the step are listed; everything else is tracked
 * internally without messaging the customer.
 */
const MILESTONE: Record<number, TrackingMilestone> = {
  42: "picked_up", // Picked Up
  6: "in_transit", // Shipped (received at origin hub)
  18: "in_transit", // In Transit
  38: "in_transit", // Reached Destination Hub
  48: "in_transit", // Reached Warehouse
  17: "out_for_delivery",
  7: "delivered",
  26: "delivered", // Fulfilled
  21: "delivery_exception", // Undelivered (NDR)
  36: "delivery_exception",
  77: "delivery_exception", // Issue related to the recipient
};

export function milestoneFor(code: number | string | undefined): TrackingMilestone | undefined {
  return MILESTONE[Number(code)];
}

export function normalizeShiprocketStatus(params: {
  awb: string;
  code: number | string | undefined;
  label: string | undefined;
  at: string | undefined;
  location?: string;
  remark?: string;
  payload: unknown;
}): NormalizedShipmentEvent | null {
  const code = Number(params.code);
  if (!params.awb || !Number.isFinite(code)) return null;
  const occurredAt = shiprocketTimeToIso(params.at);
  // No courier timestamp → can't be de-duplicated reliably; reject rather than guess.
  if (!occurredAt) return null;
  const mapped = BY_CODE[code];
  return {
    waybill: params.awb,
    status: params.label || `status ${code}`,
    statusType: String(code),
    statusCode: String(code),
    location: params.location,
    remark: params.remark,
    occurredAt,
    internalStatus: mapped?.internalStatus ?? "Shipped",
    rank: mapped?.rank ?? 0,
    milestone: mapped ? milestoneFor(code) : undefined,
    payload: params.payload,
  };
}
