import { supabaseAdmin } from "../../lib/supabase.js";
import { providerForShipment } from "../../lib/shipping/registry.js";
import { applyScan } from "./applyScan.js";

/** Stages of a Shiprocket shipment that is booked and still moving. */
const ACTIVE_STAGES = ["awb_assigned", "booked"];

/**
 * Reconciliation poll for Shiprocket shipments: catches tracking updates whose
 * webhook was lost, rejected, or not yet configured. Read-only towards the
 * courier; events go through applyScan, so the same de-duplication and
 * forward-only rules apply as for webhooks.
 *
 * Only active shipments are selected (applyScan moves a shipment to
 * stage='closed' on a final status), oldest-checked first, and each polled
 * row is touched so the next pass moves on — finished shipments can never
 * crowd out live ones.
 *
 * Delhivery shipments are never polled — production never polled them; their
 * updates arrive through the Delhivery webhook.
 */
export async function pollActiveShipments(limit = 20): Promise<{ polled: number; applied: number }> {
  const { data, error } = await supabaseAdmin
    .from("shipments")
    .select("*")
    .eq("provider", "shiprocket")
    .in("stage", ACTIVE_STAGES)
    .not("waybill", "is", null)
    .order("updated_at", { ascending: true })
    .limit(limit);
  if (error) return { polled: 0, applied: 0 };

  let polled = 0;
  let applied = 0;
  for (const row of data ?? []) {
    const provider = providerForShipment(row);
    const tracked = await provider.trackShipment({ waybill: row.waybill as string });
    polled++;
    if (tracked.ok) {
      for (const event of tracked.events) {
        const r = await applyScan(event, provider.name);
        if (r.applied) applied++;
      }
    }
    // Rotate: this row goes to the back of the queue whatever happened.
    await supabaseAdmin.from("shipments").update({ updated_at: new Date().toISOString() }).eq("id", row.id as string);
  }
  return { polled, applied };
}
