import type { Request, Response } from "express";
import { z } from "zod";
import { supabaseAdmin } from "../lib/supabase.js";
import { ApiError } from "../middleware/errors.js";
import { createShipmentForOrder } from "../services/shipping/createShipment.js";
import { runDueShipmentJobs } from "../services/shipping/jobs.js";
import { pollActiveShipments } from "../services/shipping/poll.js";
import { reconcilePendingPayments } from "../services/payments/razorpayPayments.js";
import { defaultProviderName, getProvider, providerForShipment } from "../lib/shipping/registry.js";
import { buildPackage } from "../lib/shipping/package.js";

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
 * payment reconciliation, due shipment jobs, then tracking polls.
 */
export async function drainShipmentJobs(_req: Request, res: Response) {
  const payments = await reconcilePendingPayments();
  const result = await runDueShipmentJobs();
  const polled = await pollActiveShipments();
  res.json({ ok: true, ...result, payments, polled });
}
