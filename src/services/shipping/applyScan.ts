import { supabaseAdmin } from "../../lib/supabase.js";
import type { NormalizedShipmentEvent, ProviderName } from "../../lib/shipping/provider.js";
import { eventForScan, notifyOrderEvent, type OrderEvent } from "../../lib/orderNotifications.js";
import { writeWithOptionalColumns } from "../../lib/dbCompat.js";

/**
 * Mirrors status-map.ts's ranks, keyed by the fulfillment_status STRING
 * (what's actually stored on `orders`), so "the order's current rank" can be
 * compared with "the new event's rank".
 */
const FULFILLMENT_RANK: Record<string, number> = {
  Pending: 0,
  Confirmed: 0,
  Processing: 0,
  Packed: 0,
  Manifested: 1,
  Shipped: 2,
  "Out For Delivery": 3,
  "Attempt Failed": 3,
  Returning: 3,
  Delivered: 4,
  Returned: 4,
  Cancelled: 4,
};

export interface ApplyScanResult {
  /** True if this event moved (or re-confirmed) the order's fulfillment_status. */
  applied: boolean;
  /** True if this exact (waybill, status, occurred_at) was already recorded. */
  deduped: boolean;
  /** True if no shipment row matches this waybill. */
  unmatched: boolean;
  /** True if a newer event had already been applied (recorded, not acted on). */
  stale?: boolean;
  /** True if the event would move the order backwards (recorded, not acted on). */
  rejected?: boolean;
}

/**
 * Records one courier tracking event and, if it's a real forward step,
 * advances the order's fulfillment_status and tells the customer. Called from
 * the courier webhooks and the reconciliation poll — the only place
 * that writes shipment_events or moves fulfillment_status from a courier
 * event, so these guarantees hold whichever path an event arrived by:
 *
 *  - duplicates: the same (waybill, status, occurred_at) is stored once;
 *  - out-of-order: an event older than the newest one already applied is
 *    recorded but changes nothing (a late "Picked Up" can't follow "In Transit");
 *  - invalid transitions: an event of lower rank than the order's current
 *    status (e.g. "In Transit" after "Delivered") is recorded but rejected;
 *  - notifications: only on an applied event, and at most once per order
 *    and moment (orderNotifications.ts).
 */
export async function applyScan(event: NormalizedShipmentEvent, provider: ProviderName = "shiprocket"): Promise<ApplyScanResult> {
  if (provider === "delhivery") return applyDelhiveryScan(event);

  const { data: shipment } = await supabaseAdmin
    .from("shipments")
    .select("*")
    .eq("waybill", event.waybill)
    .eq("provider", provider)
    .maybeSingle();

  // Persist the raw event first — evidence for disputes/support regardless of
  // whether we can act on it.
  const { error: insErr } = await writeWithOptionalColumns(
    {
      shipment_id: shipment?.id ?? null,
      waybill: event.waybill,
      status: event.status,
      status_type: event.statusType ?? null,
      location: event.location ?? null,
      remark: event.remark ?? null,
      occurred_at: event.occurredAt,
      payload: event.payload,
      provider,
      status_code: event.statusCode ?? null,
    } as Record<string, unknown>,
    ["provider", "status_code"],
    (row) => supabaseAdmin.from("shipment_events").insert(row),
  );
  if (insErr) {
    if (insErr.code === "23505") return { applied: false, deduped: true, unmatched: false };
    throw new Error(insErr.message);
  }

  if (!shipment) return { applied: false, deduped: false, unmatched: true };

  // rank 0 = an event status-map.ts didn't recognize — recorded only.
  if (event.rank <= 0) return { applied: false, deduped: false, unmatched: false };

  // Out-of-order: a newer event has already been applied to this shipment.
  const lastAt = shipment.last_tracking_at as string | null | undefined;
  if (lastAt && event.occurredAt < lastAt) return { applied: false, deduped: false, unmatched: false, stale: true };

  const { data: order } = await supabaseAdmin
    .from("orders")
    .select("fulfillment_status")
    .eq("id", shipment.order_id)
    .maybeSingle();
  const currentStatus = (order?.fulfillment_status as string) ?? "Pending";
  const currentRank = FULFILLMENT_RANK[currentStatus] ?? 0;

  // The monotonic guarantee: never let a lower-rank event undo a higher one.
  if (event.rank < currentRank) return { applied: false, deduped: false, unmatched: false, rejected: true };

  // Compare-and-set: only if nobody moved the order since we read it, so two
  // webhooks racing can't let the lower-ranked one land last.
  const { data: moved } = await supabaseAdmin
    .from("orders")
    .update({ fulfillment_status: event.internalStatus })
    .eq("id", shipment.order_id)
    .eq("fulfillment_status", currentStatus)
    .select("id")
    .maybeSingle();
  if (!moved) return { applied: false, deduped: false, unmatched: false };

  // A final status closes the shipment for polling.
  const closes = event.rank >= 4 && ["Delivered", "Returned", "Cancelled"].includes(event.internalStatus);
  const pickedUp = event.milestone === "picked_up" || (event.rank >= 2 && shipment.pickup_status !== "picked_up");
  await writeWithOptionalColumns(
    {
      status: event.status,
      updated_at: new Date().toISOString(),
      last_tracking_at: event.occurredAt,
      last_tracking_status: event.status,
      ...(pickedUp ? { pickup_status: "picked_up" } : {}),
      ...(closes ? { stage: "closed" } : {}),
    },
    ["stage", "last_tracking_at", "last_tracking_status", "pickup_status"],
    (row) => supabaseAdmin.from("shipments").update(row).eq("id", shipment.id),
  );

  const customerEvent = eventForScan(event);
  if (customerEvent) {
    void notifyOrderEvent(customerEvent, shipment.order_id as string, {
      waybill: event.waybill,
      courierName: (shipment.courier_name as string) ?? null,
      trackingUrl: (shipment.tracking_url as string) ?? null,
    });
  }

  return { applied: true, deduped: false, unmatched: false };
}

/**
 * Production's customer messages for a Delhivery event (origin/main
 * lib/orderNotifications.ts eventForFulfillmentStatus): Delhivery events carry
 * no tracking "milestone", so they are mapped by the status they move the
 * order to, exactly as production did.
 */
function delhiveryCustomerEvent(internalStatus: string): OrderEvent | null {
  switch (internalStatus) {
    case "Shipped":
      return "order_shipped";
    case "Out For Delivery":
      return "order_out_for_delivery";
    case "Delivered":
      return "order_delivered";
    case "Cancelled":
      return "order_cancelled";
    default:
      return null;
  }
}

/**
 * A Delhivery scan (webhook) — production's applyScan (origin/main
 * services/shipping/applyScan.ts), step for step: persist the raw scan;
 * record the courier status on the shipment; move the order forward unless
 * the event is unrecognised (rank 0) or of lower rank than the order's
 * current status; tell the customer about Shipped / Out For Delivery /
 * Delivered / Cancelled. Result shape and values are production's.
 *
 * Only two things differ, both database-side: the shipment is matched within
 * Delhivery's own rows (provider = 'delhivery'), so a Shiprocket shipment
 * carrying the same AWB can never be touched, and the event row records
 * provider = 'delhivery' (the column's default for these rows anyway).
 */
async function applyDelhiveryScan(event: NormalizedShipmentEvent): Promise<ApplyScanResult> {
  const { data: shipment } = await supabaseAdmin
    .from("shipments")
    .select("id, order_id")
    .eq("waybill", event.waybill)
    .eq("provider", "delhivery")
    .maybeSingle();

  // Persist the raw scan first — evidence for disputes/support regardless of
  // whether we can act on it.
  const { error: insErr } = await writeWithOptionalColumns(
    {
      shipment_id: shipment?.id ?? null,
      waybill: event.waybill,
      status: event.status,
      status_type: event.statusType ?? null,
      location: event.location ?? null,
      remark: event.remark ?? null,
      occurred_at: event.occurredAt,
      payload: event.payload,
      provider: "delhivery",
    } as Record<string, unknown>,
    ["provider"],
    (row) => supabaseAdmin.from("shipment_events").insert(row),
  );
  if (insErr) {
    if (insErr.code === "23505") return { applied: false, deduped: true, unmatched: false };
    throw new Error(insErr.message);
  }

  if (!shipment) return { applied: false, deduped: false, unmatched: true };

  await supabaseAdmin
    .from("shipments")
    .update({ status: event.status, updated_at: new Date().toISOString() })
    .eq("id", shipment.id);

  // rank 0 = an event status-map.ts didn't recognize — record it, but don't
  // let an unknown event touch the order's fulfillment_status.
  if (event.rank <= 0) return { applied: false, deduped: false, unmatched: false };

  const { data: order } = await supabaseAdmin
    .from("orders")
    .select("fulfillment_status")
    .eq("id", shipment.order_id)
    .maybeSingle();
  const currentRank = FULFILLMENT_RANK[(order?.fulfillment_status as string) ?? ""] ?? 0;

  // The monotonic guarantee: never let a lower-rank event undo a higher one.
  if (event.rank < currentRank) return { applied: false, deduped: false, unmatched: false };

  await supabaseAdmin.from("orders").update({ fulfillment_status: event.internalStatus }).eq("id", shipment.order_id);

  const customerEvent = delhiveryCustomerEvent(event.internalStatus);
  if (customerEvent) {
    void notifyOrderEvent(customerEvent, shipment.order_id as string, { waybill: event.waybill });
  }

  return { applied: true, deduped: false, unmatched: false };
}
