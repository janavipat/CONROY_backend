import { supabaseAdmin } from "../../lib/supabase.js";
import { providerForShipment } from "../../lib/shipping/registry.js";
import { applyScan } from "./applyScan.js";

/** Shipment statuses (raw courier labels, any case) after which nothing more is expected. */
const FINAL = /^(cancel|canceled|cancelled|delivered|rto delivered|failed$|pending$)/i;

/**
 * Reconciliation poll for Shiprocket shipments: catches tracking updates whose
 * webhook was lost, rejected, or not yet configured. Read-only towards the
 * courier; events go through applyScan, so the same de-duplication and
 * forward-only rules apply as for webhooks.
 *
 * Delhivery shipments are NOT polled — their behaviour is unchanged.
 */
export async function pollActiveShipments(limit = 20): Promise<{ polled: number; applied: number }> {
  const { data, error } = await supabaseAdmin
    .from("shipments")
    .select("*")
    .eq("provider", "shiprocket")
    .not("waybill", "is", null)
    .order("updated_at", { ascending: true })
    .limit(limit * 3);
  if (error) return { polled: 0, applied: 0 };

  let polled = 0;
  let applied = 0;
  for (const row of (data ?? []).filter((r) => !FINAL.test(String(r.status ?? ""))).slice(0, limit)) {
    const provider = providerForShipment(row);
    const tracked = await provider.trackShipment({ waybill: row.waybill as string });
    polled++;
    if (!tracked.ok) continue;
    for (const event of tracked.events) {
      const r = await applyScan(event, provider.name);
      if (r.applied) applied++;
    }
  }
  return { polled, applied };
}
