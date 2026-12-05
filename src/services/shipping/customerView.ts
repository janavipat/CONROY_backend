import { supabaseAdmin } from "../../lib/supabase.js";
import { providerForShipment, providerLabel, rowProviderName } from "../../lib/shipping/registry.js";

/**
 * What a customer may see of their shipment: the courier, the AWB, the public
 * tracking link, the latest status and the dated tracking events. Never the
 * Shiprocket order/shipment ids, errors, costs, weights, labels or manifests.
 *
 * Present only once the parcel has an AWB — before that there is nothing the
 * customer can track (the order's own fulfilment status says where it is).
 */
export interface CustomerShipment {
  courier: string | null;
  awb: string;
  trackingUrl: string | null;
  status: string | null;
  updatedAt: string | null;
  events?: { status: string; location: string | null; at: string }[];
}

type Row = Record<string, unknown>;

function view(s: Row): CustomerShipment | null {
  const awb = (s.waybill as string) || null;
  if (!awb || s.status === "Cancelled" || s.stage === "cancelled") return null;
  const provider = rowProviderName(s);
  return {
    // Shiprocket: the courier it assigned (e.g. "Blue Dart"). Delhivery: Delhivery.
    courier: (s.courier_name as string) || (provider === "delhivery" ? providerLabel(provider) : null),
    awb,
    trackingUrl: (s.tracking_url as string) || providerForShipment(s).trackingUrl(awb) || null,
    status: (s.last_tracking_status as string) || (s.status as string) || null,
    updatedAt: (s.last_tracking_at as string) || (s.updated_at as string) || null,
  };
}

/** Summaries for a list of orders (no events), keyed by order id. Best-effort. */
export async function customerShipmentsFor(orderIds: string[]): Promise<Map<string, CustomerShipment>> {
  const out = new Map<string, CustomerShipment>();
  if (!orderIds.length) return out;
  const { data, error } = await supabaseAdmin.from("shipments").select("*").in("order_id", orderIds);
  if (error) return out; // order history must still load
  for (const s of (data ?? []) as Row[]) {
    const v = view(s);
    if (v) out.set(s.order_id as string, v);
  }
  return out;
}

/** One order's shipment with its tracking events, oldest first. Best-effort. */
export async function customerShipmentWithEvents(orderId: string): Promise<CustomerShipment | null> {
  const { data: rows, error } = await supabaseAdmin.from("shipments").select("*").eq("order_id", orderId);
  if (error) return null;
  const s = ((rows ?? []) as Row[]).find((r) => view(r));
  if (!s) return null;
  const v = view(s)!;
  const { data: events } = await supabaseAdmin
    .from("shipment_events")
    .select("status, location, occurred_at")
    .eq("shipment_id", s.id as string)
    .order("occurred_at", { ascending: true })
    .limit(50);
  v.events = ((events ?? []) as Row[]).map((e) => ({
    status: String(e.status ?? ""),
    location: (e.location as string) || null,
    at: String(e.occurred_at ?? ""),
  }));
  return v;
}
