/**
 * The request/result shapes the Delhivery API code (manifest.ts, labels.ts)
 * was written against — copied unchanged from production's
 * src/lib/shipping/provider.ts (origin/main), so those files stay byte-for-byte
 * production's code apart from the import line that points here.
 *
 * The shared ShippingProvider interface (../../provider.ts) has since grown
 * for Shiprocket; the adapter in ./index.ts maps between the two, and is the
 * only place that does.
 */
import type { CreateShipmentResult, ShipAddress, ShippingError } from "../../provider.js";

export type { CreateShipmentResult };

/** Item line for a shipment — just enough for a courier's manifest/description. */
export interface ShipmentItem {
  title: string;
  quantity: number;
}

export interface CreateShipmentInput {
  /** Used as the courier's client reference — the idempotency key. */
  orderId: string;
  shipTo: ShipAddress;
  paymentMode: "prepaid" | "cod";
  /** Required when paymentMode is "cod". */
  codAmount?: number;
  items: ShipmentItem[];
  /** Total order value — couriers use this for insurance/declared value. */
  declaredValue: number;
  /** Total shipment weight in grams. */
  weightG?: number;
  /** Never set for Delhivery: production never sends package dimensions. */
  dimensionsCm?: { length: number; width: number; height: number };
}

export interface CancelShipmentInput {
  waybill: string;
}

export interface CancelShipmentResult {
  ok: boolean;
  raw: unknown;
  error?: ShippingError;
}

export interface LabelInput {
  waybill: string;
}

export interface LabelResult {
  ok: boolean;
  labelUrl?: string;
  raw?: unknown;
  error?: ShippingError;
}
