import type { Request, Response } from "express";
import { z } from "zod";
import { supabaseAdmin } from "../lib/supabase.js";
import { ApiError } from "../middleware/errors.js";
import { createShipmentForOrder } from "../services/shipping/createShipment.js";
import { runMaintenancePass } from "../services/cron.js";
import { defaultProviderName, getProvider, providerForShipment } from "../lib/shipping/registry.js";
import { buildPackage } from "../lib/shipping/package.js";
import { writeWithOptionalColumns } from "../lib/dbCompat.js";

const createShipmentBody = z.object({ provider: z.enum(["delhivery", "shiprocket"]).optional() }).default({});

/**
 * POST /api/admin/orders/:orderId/shipment — books a shipment for one order.
 * Optional body { provider } picks the courier for an order that has never
 * reached one (pilot use); otherwise the configured default applies. An
 * existing booking always stays with its own courier.
 */
export async function createShipmentAction(req: Request, res: Response) {
  const { orderId } = req.params;
  const { provider } = createShipmentBody.parse(req.body ?? {});
  const result = await createShipmentForOrder(orderId, { provider });
  res.status(result.ok ? 200 : 422).json({
    ok: result.ok,
    message: result.message,
    data: { waybill: result.waybill, provider: result.provider },
  });
}

/** GET /api/admin/orders/:orderId/shipment — current shipment state for one order. */
export async function getShipmentForOrder(req: Request, res: Response) {
  const { orderId } = req.params;
  const { data, error } = await supabaseAdmin.from("shipments").select("*").eq("order_id", orderId).maybeSingle();
  if (error) throw new ApiError(500, error.message);
  res.json({ ok: true, data: data ?? null });
}

/**
 * GET /api/admin/orders/:orderId/shipment/track — the courier's own view of a
 * shipment, read from whichever courier holds it. Read-only.
 */
export async function trackShipmentForOrder(req: Request, res: Response) {
  const { orderId } = req.params;

  const { data, error } = await supabaseAdmin
    .from("shipments")
    .select("*")
    .eq("order_id", orderId)
    .maybeSingle();
  if (error) throw new ApiError(500, error.message);

  const waybill = (data?.waybill as string | undefined) ?? undefined;
  if (!waybill) throw new ApiError(404, "No shipment for this order.");

  const provider = providerForShipment(data);
  const tracked = await provider.trackShipment({ waybill });
  res.json({
    ok: tracked.ok,
    data: {
      waybill,
      provider: provider.name,
      courierName: data?.courier_name ?? null,
      trackingUrl: data?.tracking_url ?? provider.trackingUrl(waybill) ?? null,
      localStatus: data?.status ?? null,
      courierStatus: tracked.events.at(-1)?.status ?? null,
      events: tracked.events,
      error: tracked.error?.message ?? null,
    },
  });
}

/**
 * POST /api/admin/orders/:orderId/shipment/pickup — asks the courier holding
 * the shipment to schedule pickup (Shiprocket separates this from AWB
 * assignment; automatic pickup is off unless SHIPROCKET_PICKUP_ENABLED).
 * Subject to the same live-booking switches as booking itself.
 */
export async function requestPickupAction(req: Request, res: Response) {
  const { orderId } = req.params;
  const { data: row, error } = await supabaseAdmin.from("shipments").select("*").eq("order_id", orderId).maybeSingle();
  if (error) throw new ApiError(500, error.message);
  if (!row?.waybill) throw new ApiError(404, "This order has no booked shipment.");
  const provider = providerForShipment(row);
  if (!provider.requestPickup) throw new ApiError(400, `${provider.name} schedules pickup at booking; nothing to request.`);
  const result = await provider.requestPickup({
    waybill: row.waybill as string,
    providerOrderId: (row.provider_order_id as string) ?? undefined,
    providerShipmentId: (row.provider_shipment_id as string) ?? undefined,
  });
  if (result.ok) {
    await writeWithOptionalColumns(
      { stage: "booked", status: "Pickup Booked", pickup_scheduled_at: result.scheduledFor ?? null, last_error: null, updated_at: new Date().toISOString() },
      ["stage", "pickup_scheduled_at", "last_error"],
      (r) => supabaseAdmin.from("shipments").update(r).eq("id", row.id as string),
    );
  }
  res.status(result.ok ? 200 : 422).json({ ok: result.ok, message: result.ok ? "Pickup requested." : result.error?.message, data: { scheduledFor: result.scheduledFor ?? null } });
}

const serviceabilityQuery = z.object({
  pincode: z.string().regex(/^\d{6}$/, "Enter a 6-digit pincode"),
  cod: z.enum(["true", "false", "1", "0"]).optional(),
  weightG: z.coerce.number().int().positive().optional(),
  value: z.coerce.number().nonnegative().optional(),
  provider: z.enum(["delhivery", "shiprocket"]).optional(),
});

/**
 * GET /api/admin/shipping/serviceability?pincode=&cod=&weightG=&provider=
 * Read-only courier check (and, for Shiprocket, the courier options with
 * rates and ETAs). Never creates anything.
 */
export async function checkServiceabilityAction(req: Request, res: Response) {
  const q = serviceabilityQuery.parse(req.query);
  const provider = getProvider(q.provider ?? defaultProviderName());
  const pkg = buildPackage([{ quantity: 1, weightG: q.weightG }]);
  const result = await provider.checkServiceability({
    deliveryPincode: q.pincode,
    cod: q.cod === "true" || q.cod === "1",
    weightG: pkg.weightG,
    declaredValue: q.value,
    dimensionsCm: pkg.dimensionsCm,
  });
  res.json({ ok: result.ok, provider: provider.name, data: { ...result, raw: undefined } });
}

/**
 * POST /api/admin/shipments/drain — runs everything the daily cron runs:
 * due shipment jobs first, then payment reconciliation and tracking polls,
 * each isolated so one failing can't stop the others.
 */
export async function drainShipmentJobs(_req: Request, res: Response) {
  res.json({ ok: true, ...(await runMaintenancePass()) });
}
