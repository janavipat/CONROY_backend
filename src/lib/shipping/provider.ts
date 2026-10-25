import type { ShipAddress } from "../pricing.js";

export type { ShipAddress };

/** Couriers this backend can talk to. Stored as `shipments.provider`. */
export type ProviderName = "delhivery" | "shiprocket";

/** Item line for a shipment. */
export interface ShipmentItem {
  title: string;
  quantity: number;
  /** Courier SKU (Shiprocket requires one per item). */
  sku?: string;
  /** Unit selling price in rupees, GST-inclusive. */
  unitPrice?: number;
  hsn?: string;
}

export interface CreateShipmentInput {
  /** Used as the courier's client reference — the idempotency key. */
  orderId: string;
  /** When the order was placed (ISO) — some couriers want an order date. */
  orderDate?: string;
  shipTo: ShipAddress;
  /** Billing email; couriers like Shiprocket require one. */
  email?: string;
  paymentMode: "prepaid" | "cod";
  /** ISO currency of the order. Couriers here are domestic (INR only). */
  currency?: string;
  /** Required when paymentMode is "cod". */
  codAmount?: number;
  items: ShipmentItem[];
  /** Total order value — couriers use this for insurance/declared value. */
  declaredValue: number;
  /** Order sub-total before discount, and the discount (rupees). */
  subTotal?: number;
  discount?: number;
  /** Total shipment weight in grams. */
  weightG?: number;
  /** Package dimensions. Delhivery still receives none (unchanged behaviour). */
  dimensionsCm?: { length: number; width: number; height: number };
  /**
   * Progress from an earlier, interrupted attempt (multi-step couriers):
   * an attempt resumes instead of creating a second courier order.
   */
  resume?: ShipmentRef;
}

export interface ShippingError {
  message: string;
  classification: "transient" | "permanent";
  code?: string;
  httpStatus?: number;
}

/** How far a booking got. Single-call couriers jump straight to "booked". */
export type BookingStage = "order_created" | "awb_assigned" | "booked";

export interface CreateShipmentResult {
  ok: boolean;
  refNo: string;
  waybill?: string;
  /** Raw provider status string, e.g. "Manifested". */
  status?: string;
  raw: unknown;
  error?: ShippingError;
  /** Courier-side identifiers (multi-step couriers). */
  providerOrderId?: string;
  providerShipmentId?: string;
  courierName?: string;
  courierId?: string;
  trackingUrl?: string;
  labelUrl?: string;
  /** Present on success, and on failure when partial progress must be kept. */
  stage?: BookingStage;
}

/** Everything known about one courier booking. */
export interface ShipmentRef {
  waybill?: string;
  providerOrderId?: string;
  providerShipmentId?: string;
  /** Our order id as sent to the courier. */
  externalRef?: string;
}

export interface CancelShipmentInput extends ShipmentRef {
  waybill: string;
}

export interface CancelShipmentResult {
  ok: boolean;
  raw: unknown;
  error?: ShippingError;
}

/**
 * The outcome callers act on. Replaces matching on courier error wording.
 *  cancelled         — the courier confirmed it
 *  cancel_requested  — accepted, completes asynchronously (Shiprocket AWB cancel)
 *  not_found         — courier has no such booking: nothing to collect
 *  in_transit        — already collected; cannot be stopped
 *  failed            — unresolved; the caller must not assume it's stopped
 */
export type CancelOutcome = "cancelled" | "cancel_requested" | "not_found" | "in_transit" | "failed";

export interface StructuredCancelResult {
  outcome: CancelOutcome;
  message?: string;
  raw: unknown;
}

export interface TrackShipmentInput {
  waybill: string;
}

/** A single courier scan, normalized to this project's internal status model. */
export interface NormalizedShipmentEvent {
  waybill: string;
  /** Raw courier status string, e.g. "Dispatched", "In Transit". */
  status: string;
  statusType?: string;
  /** Courier's own status code, when it has one (Shiprocket's numeric ids). */
  statusCode?: string;
  location?: string;
  remark?: string;
  /** The courier's own event time — not when we received the webhook/poll. */
  occurredAt: string;
  /** This project's fulfillment_status value this event maps to. */
  internalStatus: string;
  /** Monotonic rank — see status-map.ts. Never apply an event with a lower
   *  rank than the order's current one; events can arrive out of order. */
  rank: number;
  payload: unknown;
}

export interface TrackingResult {
  ok: boolean;
  events: NormalizedShipmentEvent[];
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

export interface CourierOption {
  courierId: string;
  courierName: string;
  /** Total rate in rupees, including COD charges where applicable. */
  rate?: number;
  estimatedDays?: number;
  etd?: string;
  codAvailable: boolean;
}

export interface ServiceabilityQuery {
  deliveryPincode: string;
  cod: boolean;
  weightG?: number;
  declaredValue?: number;
  dimensionsCm?: { length: number; width: number; height: number };
}

export interface ServiceabilityResult {
  ok: boolean;
  serviceable: boolean;
  codAvailable: boolean;
  prepaidAvailable: boolean;
  /** Aggregators (Shiprocket) list every courier that can deliver. */
  couriers?: CourierOption[];
  recommendedCourierId?: string;
  raw: unknown;
  error?: ShippingError;
}

/**
 * A courier integration. Business logic (services/shipping/*) depends on this
 * interface, never on a provider's own request/response shapes, and always
 * reaches a provider through lib/shipping/registry.ts.
 */
export interface ShippingProvider {
  readonly name: ProviderName;
  createShipment(input: CreateShipmentInput): Promise<CreateShipmentResult>;
  /** Raw cancel (kept for Delhivery compatibility). */
  cancelShipment(input: CancelShipmentInput): Promise<CancelShipmentResult>;
  /** Cancel with an outcome callers can act on. */
  cancelBooking(ref: ShipmentRef & { booked: boolean }): Promise<StructuredCancelResult>;
  trackShipment(input: TrackShipmentInput): Promise<TrackingResult>;
  generateLabel(input: LabelInput): Promise<LabelResult>;
  checkServiceability(query: ServiceabilityQuery): Promise<ServiceabilityResult>;
  /**
   * Looks up a booking the courier already has for our order id — used before
   * any (re)create so a retry after a timeout never books twice. Null when
   * none exists or the courier can't answer.
   */
  findExisting(externalRef: string): Promise<CreateShipmentResult | null>;
  /**
   * Requests courier pickup for an already-booked shipment (couriers that
   * separate AWB assignment from pickup). Absent for single-call couriers.
   */
  requestPickup?(ref: ShipmentRef): Promise<{ ok: boolean; scheduledFor?: string; raw: unknown; error?: ShippingError }>;
  /** Public tracking page for an AWB, if the courier has one. */
  trackingUrl(waybill: string): string | undefined;
  /** Normalizes one raw webhook/poll event into this project's status model. */
  normalizeStatus(raw: unknown): NormalizedShipmentEvent | null;
}
