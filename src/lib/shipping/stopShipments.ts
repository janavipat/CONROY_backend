import { supabaseAdmin } from "../supabase.js";
import { providerForShipment } from "./registry.js";
import { writeWithOptionalColumns } from "../dbCompat.js";

export interface StopShipmentsResult {
  /**
   * Shipment rows whose courier booking is confirmed stopped (or accepted for
   * cancellation). The caller writes its own state change first and only then
   * touches these rows, so a failure can never leave the courier cancelled and
   * the order still live.
   */
  stopped: string[];
  /**
   * Rows whose booking was in flight. They are flagged cancel_requested; the
   * booking cancels itself at the courier as soon as it completes
   * (createShipment.ts, "Idempotency layer 4"). If the caller's own state
   * change then fails, it MUST call clearCancelRequests(pending).
   */
  pending: string[];
  /**
   * Set when the courier refused. The caller must leave every record exactly
   * as it was and surface this to the operator. (Flags set by this call have
   * already been cleared.)
   */
  blocked?: { status: number; message: string };
}

type ShipmentRow = {
  id: string;
  provider?: string | null;
  waybill: string | null;
  create_response: unknown;
  stage?: string | null;
  booking_started_at?: string | null;
  provider_order_id?: string | null;
  provider_shipment_id?: string | null;
};

const BOOKING_STALE_MS = 5 * 60_000;

async function setCancelRequested(ids: string[], value: string | null): Promise<void> {
  if (!ids.length) return;
  await writeWithOptionalColumns({ cancel_requested_at: value }, ["cancel_requested_at"], (row) =>
    supabaseAdmin.from("shipments").update(row).in("id", ids),
  );
}

/**
 * Withdraws in-flight cancellation flags — for a caller whose own state change
 * failed after stopShipmentsForOrder succeeded, so a booking finishing later
 * doesn't cancel the courier booking of an order that is still live.
 */
export async function clearCancelRequests(ids: string[]): Promise<void> {
  await setCancelRequested(ids, null);
}

/**
 * Stops every live courier booking for an order — each through the courier
 * that holds it (`shipments.provider`), never the current default. Shared by
 * the customer cancellation and the admin delete so the two can't drift apart.
 *
 * Nothing here changes order state — the decision is returned and the caller
 * decides what to persist.
 */
export async function stopShipmentsForOrder(orderId: string): Promise<StopShipmentsResult> {
  // Every shipment row, not one: a re-attempted booking can leave a second
  // waybill behind, and maybeSingle() would skip the courier cancellation.
  const { data: shipmentRows } = await supabaseAdmin
    .from("shipments")
    .select("*")
    .eq("order_id", orderId)
    .neq("status", "Cancelled");

  const stopped: string[] = [];
  const pending: string[] = [];

  const blocked = async (status: number, message: string): Promise<StopShipmentsResult> => {
    // Nothing is going to change: withdraw the flags this call set.
    await clearCancelRequests(pending);
    return { stopped, pending: [], blocked: { status, message } };
  };

  for (const shipment of (shipmentRows ?? []) as ShipmentRow[]) {
    const waybill = shipment.waybill ?? undefined;
    const providerOrderId = shipment.provider_order_id ?? undefined;

    if (!waybill && !providerOrderId) {
      // A booking may be in flight right now: flag it so it cancels itself the
      // moment the courier replies. Nothing exists at the courier yet.
      const inFlight =
        shipment.stage === "booking" &&
        Boolean(shipment.booking_started_at) &&
        Date.now() - new Date(shipment.booking_started_at as string).getTime() < BOOKING_STALE_MS;
      if (inFlight) {
        await setCancelRequested([shipment.id], new Date().toISOString());
        pending.push(shipment.id);
      }
      continue;
    }

    const provider = providerForShipment(shipment);
    // Delhivery (production's rule): a row Delhivery never acknowledged was
    // never really booked, so there is no pickup to stop — used to avoid
    // blocking on a stale row. Shiprocket: any courier order id or AWB is a
    // booking.
    const booked =
      provider.name === "delhivery"
        ? (shipment.create_response as { success?: boolean } | null)?.success === true
        : Boolean(waybill || providerOrderId);

    const result = await provider.cancelBooking({
      waybill,
      providerOrderId,
      providerShipmentId: shipment.provider_shipment_id ?? undefined,
      externalRef: orderId,
      booked,
    });

    if (result.outcome === "in_transit") {
      return blocked(
        409,
        "This order is already with the courier and can no longer be cancelled. Please refuse the delivery or start a return once it arrives.",
      );
    }
    if (result.outcome === "failed") {
      // Unresolved — nothing changes while a live shipment could still go out.
      // (The Delhivery adapter has already logged production's own line.)
      if (provider.name !== "delhivery") console.warn(`${provider.name} cancel unresolved for order ${orderId}: ${result.message ?? ""}`);
      return blocked(503, "We couldn't confirm the cancellation with the courier. Please try again in a moment.");
    }
    // cancelled / cancel_requested / not_found: nothing will be collected.
    stopped.push(shipment.id);
  }

  return { stopped, pending };
}

/**
 * Records that the courier has released these shipments.
 *
 * Callers run this only after their own state change has landed, so a failure
 * here can never leave the courier cancelled and the order still live. It also
 * makes a repeated delete or cancel a no-op: stopShipmentsForOrder skips rows
 * already marked Cancelled, so the courier is never asked twice.
 */
export async function markShipmentsCancelled(shipmentIds: string[]): Promise<void> {
  if (!shipmentIds.length) return;
  const { error } = await writeWithOptionalColumns(
    { status: "Cancelled", updated_at: new Date().toISOString(), cancelled_at: new Date().toISOString(), stage: "cancelled" },
    ["cancelled_at", "stage"],
    (row) => supabaseAdmin.from("shipments").update(row).in("id", shipmentIds),
  );
  if (error) console.warn("Shipment rows not marked cancelled:", error.message);
}
