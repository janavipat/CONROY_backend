import type { ShipAddress } from "../pricing.js";

export type { ShipAddress };

/**
 * Courier names a shipment row can carry (`shipments.provider`). NEW
 * shipments use SHIPPING_PROVIDER_DEFAULT (default "shiprocket"); an existing
 * shipment is always handled by the courier recorded on its row.
 */
export type ProviderName = "shiprocket" | "delhivery";

/** Item line for a shipment. */
export interface ShipmentItem {
  title: string;
  quantity: number;
  /** Courier SKU (Shiprocket requires one per item). */
  sku: string;
  /** Unit selling price in rupees, GST-inclusive. */
  unitPrice: number;
  /** HSN code, when the order line carries one. Never guessed. */
  hsn?: string | null;
}

export interface PackageDimensions {
  length: number;
  breadth: number;
  height: number;
}

export interface CreateShipmentInput {
  /** CONROY's order id — the courier's order_id and the idempotency key. */
  orderId: string;
  /** When the order was placed (ISO). */
  orderDate?: string;
  /** Delivery address. */
  shipTo: ShipAddress;
  /**
   * Billing address, only when the order has one distinct from delivery.
   * CONROY's checkout collects a single address today, so this is unset and
   * the delivery address is sent as both (shipping_is_billing).
   */
  billTo?: ShipAddress;
  /** The shopper's email. Required by Shiprocket; never substituted. */
  email?: string;
  paymentMode: "prepaid" | "cod";
  /** ISO currency of the order. Shiprocket domestic orders are INR only. */
  currency?: string;
  items: ShipmentItem[];
  /** Sum of the item lines (price × quantity), rupees. */
  itemsTotal: number;
  /** Order-level discount (offer), rupees. */
  discount: number;
  /** Shipping charged to the customer, rupees (CONROY: always 0 today). */
  shippingCharges: number;
  /** Amount payable by the customer = itemsTotal − discount + shippingCharges. */
  payable: number;
  /** Final packed parcel, grams. */
  weightG: number;
  /**
   * Final packed parcel, centimetres. Shiprocket requires it (its payload
   * validation refuses a booking without one); Delhivery never receives it —
   * production's Delhivery payload has no dimensions.
   */
  dimensionsCm?: PackageDimensions;
  /**
   * Progress from an earlier, interrupted attempt (multi-step couriers):
   * an attempt resumes instead of creating a second courier order.
   */
  resume?: ShipmentRef;
  /**
   * Stop once the Shiprocket order exists (no AWB, label or pickup), even when
   * booking is enabled — the automatic path with SHIPROCKET_AUTO_BOOKING=order.
   */
  stopAfterOrder?: boolean;
  /**
   * A courier the admin chose (Shiprocket courier company id). Used instead of
   * SHIPROCKET_COURIER_POLICY; refused if it can't deliver this parcel.
   */
  courierId?: string;
}

export interface ShippingError {
  message: string;
  classification: "transient" | "permanent";
  code?: string;
  httpStatus?: number;
}

/** How far a booking got. */
export type BookingStage = "order_created" | "awb_assigned" | "booked";

export interface CreateShipmentResult {
  ok: boolean;
  refNo: string;
  waybill?: string;
  /** Raw provider status string, e.g. "AWB Assigned". */
  status?: string;
  raw: unknown;
  error?: ShippingError;
  providerOrderId?: string;
  providerShipmentId?: string;
  courierName?: string;
  courierId?: string;
  trackingUrl?: string;
  labelUrl?: string;
  manifestUrl?: string;
  /** Freight quoted by the courier for this parcel, rupees. */
  shippingCharge?: number;
  /** Weight the courier will bill on (kg), as reported at AWB assignment. */
  appliedWeightKg?: number;
  pickupStatus?: "not_requested" | "requested" | "failed";
  pickupScheduledFor?: string;
  pickupToken?: string;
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

/**
 * The outcome callers act on. Replaces matching on courier error wording.
 *  cancelled         — the courier confirmed it
 *  cancel_requested  — accepted, completes asynchronously (AWB cancel)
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
  /** Raw courier status string, e.g. "IN TRANSIT". */
  status: string;
  statusType?: string;
  /** Courier's own status code (Shiprocket's numeric ids). */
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
  /** The tracking moment the customer may be told about, if any. */
  milestone?: TrackingMilestone;
  payload: unknown;
}

/** Customer-facing tracking moments (see orderNotifications.ts). */
export type TrackingMilestone = "picked_up" | "in_transit" | "out_for_delivery" | "delivered" | "delivery_exception";

export interface TrackingResult {
  ok: boolean;
  events: NormalizedShipmentEvent[];
  raw: unknown;
  error?: ShippingError;
}

export interface DocumentResult {
  ok: boolean;
  url?: string;
  raw?: unknown;
  error?: ShippingError;
}

export interface PickupResult {
  ok: boolean;
  scheduledFor?: string;
  token?: string;
  raw: unknown;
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
  weightG: number;
  declaredValue?: number;
  dimensionsCm?: PackageDimensions;
}

export interface ServiceabilityResult {
  ok: boolean;
  serviceable: boolean;
  codAvailable: boolean;
  prepaidAvailable: boolean;
  couriers?: CourierOption[];
  recommendedCourierId?: string;
  raw: unknown;
  error?: ShippingError;
}

/**
 * The courier integration. Business logic (services/shipping/*) depends on
 * this interface, never on the courier's own request/response shapes, and
 * always reaches it through lib/shipping/registry.ts.
 */
export interface ShippingProvider {
  readonly name: ProviderName;
  createShipment(input: CreateShipmentInput): Promise<CreateShipmentResult>;
  /** Cancel with an outcome callers can act on. */
  cancelBooking(ref: ShipmentRef & { booked: boolean }): Promise<StructuredCancelResult>;
  trackShipment(input: TrackShipmentInput): Promise<TrackingResult>;
  /** (Re)generates the shipping label for a booking that has an AWB. */
  generateLabel(ref: ShipmentRef): Promise<DocumentResult>;
  /** Generates the pickup manifest (after pickup has been requested). */
  generateManifest(ref: ShipmentRef): Promise<DocumentResult>;
  /** Requests courier pickup for a booking that has an AWB. */
  requestPickup(ref: ShipmentRef): Promise<PickupResult>;
  checkServiceability(query: ServiceabilityQuery): Promise<ServiceabilityResult>;
  /**
   * Looks up a booking the courier already has for our order id — used before
   * any (re)create so a retry after a timeout never books twice. Null when
   * none exists or the courier can't answer.
   */
  findExisting(externalRef: string): Promise<CreateShipmentResult | null>;
  /** Public tracking page for an AWB, if the courier has one. */
  trackingUrl(waybill: string): string | undefined;
  /** Normalizes one raw webhook/poll event into this project's status model. */
  normalizeStatus(raw: unknown): NormalizedShipmentEvent | null;
}
