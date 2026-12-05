import type { Request, Response } from "express";
import { z } from "zod";
import { supabaseAdmin } from "../lib/supabase.js";
import { ApiError } from "../middleware/errors.js";
import { createShipmentForOrder, packageForOrder, SHIPMENT_OPTIONAL_COLUMNS } from "../services/shipping/createShipment.js";
import { runMaintenancePass } from "../services/cron.js";
import { activeProvider, defaultProviderName, getProvider, providerForShipment, providerLabel, rowProviderName } from "../lib/shipping/registry.js";
import { bookingBlockedReason } from "../lib/shipping/providers/shiprocket/index.js";
import { isNotApplicable } from "../lib/shipping/providers/delhivery/index.js";
import { buildPackage } from "../lib/shipping/package.js";
import { writeWithOptionalColumns } from "../lib/dbCompat.js";
import { listStrandedShiprocketShipments, recoverShipmentToDelhivery } from "../services/shipping/recovery.js";

const createShipmentBody = z
  .object({
    // Operator confirmation for moving a Delhivery attempt without an AWB to
    // Shiprocket (see CreateShipmentOptions in createShipment.ts).
    confirmNoDelhiveryBooking: z.boolean().optional(),
  })
  .default({});

/**
 * POST /api/admin/orders/:orderId/shipment — books the order with its courier:
 * the one on its shipment row, or SHIPPING_PROVIDER_DEFAULT (default
 * Shiprocket) for a new one. Idempotent: an order that already has an AWB is
 * reported, never booked twice. Never switches courier on failure.
 */
export async function createShipmentAction(req: Request, res: Response) {
  const { orderId } = req.params;
  const body = createShipmentBody.parse(req.body ?? {});
  const result = await createShipmentForOrder(orderId, { ...body, trigger: "admin" });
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

async function shipmentRow(orderId: string): Promise<Record<string, unknown>> {
  const { data, error } = await supabaseAdmin.from("shipments").select("*").eq("order_id", orderId).maybeSingle();
  if (error) throw new ApiError(500, error.message);
  if (!data?.waybill) throw new ApiError(404, "This order has no booked shipment.");
  return data as Record<string, unknown>;
}

function refOf(row: Record<string, unknown>) {
  return {
    waybill: row.waybill as string,
    providerOrderId: (row.provider_order_id as string) ?? undefined,
    providerShipmentId: (row.provider_shipment_id as string) ?? undefined,
  };
}

async function patchShipment(id: string, patch: Record<string, unknown>) {
  await writeWithOptionalColumns({ ...patch, updated_at: new Date().toISOString() }, SHIPMENT_OPTIONAL_COLUMNS, (r) =>
    supabaseAdmin.from("shipments").update(r).eq("id", id),
  );
}

/**
 * GET /api/admin/orders/:orderId/shipment/track — the courier's own view of a
 * shipment, through the courier that holds it (Delhivery: production's
 * tracking call, GET /api/v1/packages/json/). Read-only.
 */
export async function trackShipmentForOrder(req: Request, res: Response) {
  const row = await shipmentRow(req.params.orderId);
  const waybill = row.waybill as string;
  const provider = providerForShipment(row);
  const tracked = await provider.trackShipment({ waybill });
  res.json({
    ok: tracked.ok,
    data: {
      waybill,
      provider: provider.name,
      courierName: row.courier_name ?? null,
      trackingUrl: row.tracking_url ?? provider.trackingUrl(waybill) ?? null,
      localStatus: row.status ?? null,
      courierStatus: tracked.events.at(-1)?.status ?? null,
      events: tracked.events,
      error: tracked.error?.message ?? null,
    },
  });
}

/**
 * POST /api/admin/orders/:orderId/shipment/pickup — requests courier pickup,
 * then generates the manifest (the documented order). Subject to the same
 * live-booking switches as booking itself.
 */
export async function requestPickupAction(req: Request, res: Response) {
  const row = await shipmentRow(req.params.orderId);
  const provider = providerForShipment(row);
  const result = await provider.requestPickup(refOf(row));
  if (!result.ok && isNotApplicable(result.error)) {
    // Delhivery: no such step (no call made) — nothing recorded on the row.
    res.status(422).json({ ok: false, message: result.error?.message, data: null });
    return;
  }
  if (!result.ok) {
    await patchShipment(row.id as string, { pickup_status: "failed", last_error: result.error?.message?.slice(0, 1000) ?? null });
    res.status(422).json({ ok: false, message: result.error?.message ?? "Pickup could not be requested.", data: null });
    return;
  }
  const manifest = await provider.generateManifest(refOf(row));
  await patchShipment(row.id as string, {
    stage: "booked",
    status: "Pickup Booked",
    pickup_status: "requested",
    pickup_scheduled_at: result.scheduledFor ?? null,
    pickup_token: result.token ?? null,
    ...(manifest.ok ? { manifest_url: manifest.url } : {}),
    last_error: null,
  });
  res.json({
    ok: true,
    message: manifest.ok ? "Pickup requested and manifest generated." : `Pickup requested. Manifest not generated yet: ${manifest.error?.message ?? ""}`,
    data: { scheduledFor: result.scheduledFor ?? null, manifestUrl: manifest.ok ? manifest.url : null },
  });
}

/** POST /api/admin/orders/:orderId/shipment/label — (re)generates the shipping label. */
export async function regenerateLabelAction(req: Request, res: Response) {
  const row = await shipmentRow(req.params.orderId);
  const provider = providerForShipment(row);
  const label = await provider.generateLabel(refOf(row));
  if (!label.ok) {
    res.status(422).json({ ok: false, message: label.error?.message ?? `${providerLabel(provider.name)} could not generate the label.`, data: null });
    return;
  }
  await patchShipment(row.id as string, { label_url: label.url });
  res.json({ ok: true, message: "Label generated.", data: { labelUrl: label.url } });
}

/** POST /api/admin/orders/:orderId/shipment/manifest — the pickup manifest (after pickup). */
export async function generateManifestAction(req: Request, res: Response) {
  const row = await shipmentRow(req.params.orderId);
  const provider = providerForShipment(row);
  const manifest = await provider.generateManifest(refOf(row));
  if (!manifest.ok) {
    // (Delhivery: "not applicable", no call made.)
    res.status(422).json({ ok: false, message: manifest.error?.message ?? "The manifest could not be generated.", data: null });
    return;
  }
  await patchShipment(row.id as string, { manifest_url: manifest.url });
  res.json({ ok: true, message: "Manifest generated.", data: { manifestUrl: manifest.url } });
}

/**
 * Whether this order's shipment is (or, with no shipment yet, will be) a
 * Shiprocket one. Courier choice and AWB assignment exist only there; an
 * order whose row says Delhivery keeps Delhivery's own actions.
 */
async function shiprocketShipmentOrThrow(orderId: string): Promise<Record<string, unknown> | null> {
  const { data: row, error } = await supabaseAdmin.from("shipments").select("*").eq("order_id", orderId).maybeSingle();
  if (error) throw new ApiError(500, error.message);
  const provider = row ? rowProviderName(row) : defaultProviderName();
  if (provider !== "shiprocket") {
    throw new ApiError(
      422,
      row
        ? "This order's shipment is with Delhivery. Courier choice and AWB assignment are for Shiprocket shipments; use the Delhivery actions."
        : "New shipments go to Delhivery (SHIPPING_PROVIDER_DEFAULT=delhivery). Courier choice is for Shiprocket shipments.",
    );
  }
  return (row as Record<string, unknown>) ?? null;
}

/**
 * GET /api/admin/orders/:orderId/shipment/couriers — Shiprocket couriers that
 * can carry THIS order's parcel (real weight + measured size) to its pincode,
 * with rate, ETA and COD availability. Read-only: nothing is created.
 */
export async function listCouriersForOrder(req: Request, res: Response) {
  const { orderId } = req.params;
  const row = await shiprocketShipmentOrThrow(orderId);
  if (row?.waybill) throw new ApiError(422, `This order already has AWB ${String(row.waybill)}.`);
  const { data: order, error } = await supabaseAdmin.from("orders").select("*, items:order_items(*)").eq("id", orderId).maybeSingle();
  if (error) throw new ApiError(500, error.message);
  if (!order) throw new ApiError(404, "Order not found.");
  const packing = await packageForOrder(order as Record<string, unknown>);
  if (!packing.ok) throw new ApiError(422, packing.message);
  const cod = order.status === "cod_pending";
  const result = await getProvider("shiprocket").checkServiceability({
    deliveryPincode: String(order.ship_pincode ?? ""),
    cod,
    weightG: packing.pkg.weightG,
    declaredValue: Number(order.subtotal ?? 0) - Number(order.discount ?? 0),
    dimensionsCm: packing.pkg.dimensionsCm,
  });
  if (!result.ok) throw new ApiError(422, result.error?.message ?? "Shiprocket could not list couriers for this order.");
  res.json({
    ok: true,
    data: {
      pincode: order.ship_pincode ?? null,
      cod,
      weightG: packing.pkg.weightG,
      dimensionsCm: packing.pkg.dimensionsCm,
      bags: packing.pkg.bags,
      recommendedCourierId: result.recommendedCourierId ?? null,
      couriers: (result.couriers ?? []).filter((c) => !cod || c.codAvailable),
    },
  });
}

const assignAwbBody = z.object({
  // Shiprocket courier company id, from GET …/shipment/couriers.
  courierId: z.string().trim().regex(/^\d{1,10}$/, "Choose a courier from the list."),
});

/**
 * POST /api/admin/orders/:orderId/shipment/awb {courierId} — Shiprocket only:
 * assigns the chosen courier and generates the AWB (then the label, and the
 * pickup where enabled), resuming from the existing Shiprocket order — never a
 * second one. Idempotent: an order that already has an AWB keeps it.
 */
export async function assignAwbAction(req: Request, res: Response) {
  const { orderId } = req.params;
  const { courierId } = assignAwbBody.parse(req.body ?? {});
  const row = await shiprocketShipmentOrThrow(orderId);
  if (row?.waybill) {
    res.json({ ok: true, message: `Already has AWB ${String(row.waybill)}.`, data: { waybill: row.waybill } });
    return;
  }
  const blocked = bookingBlockedReason();
  if (blocked) throw new ApiError(422, `${blocked} The courier and AWB can't be assigned from CONROY right now.`);
  const result = await createShipmentForOrder(orderId, { trigger: "admin", courierId });
  res.status(result.ok ? 200 : 422).json({ ok: result.ok, message: result.message, data: { waybill: result.waybill ?? null } });
}

const serviceabilityQuery = z.object({
  pincode: z.string().regex(/^\d{6}$/, "Enter a 6-digit pincode"),
  cod: z.enum(["true", "false", "1", "0"]).optional(),
  // A parcel weight is required: courier quotes depend on it, and no default
  // weight is ever assumed.
  weightG: z.coerce.number().int().positive(),
  value: z.coerce.number().nonnegative().optional(),
});

/**
 * GET /api/admin/shipping/serviceability?pincode=&cod=&weightG=&value=
 * Read-only Shiprocket check: couriers with rates and ETAs. Creates nothing.
 * Uses the smallest configured box for its dimensions when one exists.
 *
 * Only while Shiprocket is the default courier. With Delhivery (the default)
 * it answers without contacting any courier: production never called a
 * serviceability API, and Shiprocket stays dormant.
 */
export async function checkServiceabilityAction(req: Request, res: Response) {
  const q = serviceabilityQuery.parse(req.query);
  if (defaultProviderName() !== "shiprocket") {
    res.json({
      ok: false,
      provider: defaultProviderName(),
      message: "Courier quotes are available only when Shiprocket is the default courier (SHIPPING_PROVIDER_DEFAULT=shiprocket). No courier was contacted.",
      data: null,
    });
    return;
  }
  const packed = buildPackage([{ title: "parcel", quantity: 1, weightG: q.weightG }]);
  const result = await activeProvider().checkServiceability({
    deliveryPincode: q.pincode,
    cod: q.cod === "true" || q.cod === "1",
    weightG: q.weightG,
    declaredValue: q.value,
    dimensionsCm: packed.ok ? packed.pkg.dimensionsCm : undefined,
  });
  res.json({ ok: result.ok, provider: "shiprocket", data: { ...result, raw: undefined } });
}

/**
 * POST /api/admin/shipments/drain — runs everything the daily cron runs:
 * due shipment jobs first, then payment reconciliation and tracking polls,
 * each isolated so one failing can't stop the others.
 */
export async function drainShipmentJobs(_req: Request, res: Response) {
  res.json({ ok: true, ...(await runMaintenancePass()) });
}

/**
 * GET /api/admin/shipping/recovery — orders whose shipment is assigned to
 * Shiprocket while Delhivery is the default (e.g. after Shiprocket was the
 * default by mistake), each with whether it can be moved. Read-only; no
 * courier is contacted.
 */
export async function listShipmentRecoveryAction(_req: Request, res: Response) {
  res.json({ ok: true, data: await listStrandedShiprocketShipments() });
}

/**
 * POST /api/admin/orders/:orderId/shipment/recover-to-delhivery — explicit
 * admin action: moves a stranded Shiprocket row that was never sent to
 * Shiprocket over to Delhivery. Books nothing and contacts no courier.
 */
export async function recoverShipmentToDelhiveryAction(req: Request, res: Response) {
  // body.reason is required and validated by the service (400 when missing,
  // blank or too long), independent of the admin panel's own check.
  const result = await recoverShipmentToDelhivery(req.params.orderId, "admin", (req.body as { reason?: unknown } | undefined)?.reason);
  res.json({ ok: true, message: result.message, data: null });
}
