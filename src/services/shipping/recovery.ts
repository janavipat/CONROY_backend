import { supabaseAdmin } from "../../lib/supabase.js";
import { ApiError } from "../../middleware/errors.js";
import { isMissingColumnError } from "../../lib/dbCompat.js";
import { defaultProviderName } from "../../lib/shipping/registry.js";

/**
 * Recovery for orders that were assigned to Shiprocket while
 * SHIPPING_PROVIDER_DEFAULT=shiprocket (e.g. by mistake) and are stranded
 * there after the default goes back to Delhivery: the courier is fixed on the
 * shipment row, so without this they keep retrying Shiprocket.
 *
 * Rules:
 *  - only an explicit admin action moves a row (never automatic);
 *  - only a row with NO real Shiprocket shipment: no Shiprocket order/shipment
 *    id, AWB, label, manifest, pickup or tracking event, not mid-booking, and
 *    every recorded attempt refused BEFORE any Shiprocket call;
 *  - moving books nothing. The row becomes a Delhivery row marked
 *    recovered_from='shiprocket'; createShipmentForOrder then refuses every
 *    automatic attempt for it, so only the admin's "Send to Delhivery" books it.
 */

/**
 * Error codes the Shiprocket adapter returns before contacting Shiprocket at
 * all (createShipment in providers/shiprocket/index.ts, bookShiprocket's own
 * pre-flight checks). Any other recorded outcome may have reached Shiprocket.
 */
export const PRE_NETWORK_REFUSAL_CODES = new Set(["BOOKING_DISABLED", "INVALID_ORDER", "PRE_FLIGHT"]);

export interface RecoveryCheck {
  /** A Shiprocket row while Delhivery is the default. */
  stranded: boolean;
  /** The admin may move it to Delhivery. */
  eligible: boolean;
  reason: string;
}

const NOT_STRANDED: RecoveryCheck = { stranded: false, eligible: false, reason: "" };

/**
 * Whether a shipment row can be moved from Shiprocket to Delhivery. Pure: the
 * caller passes the order and how many tracking events the row has.
 */
export function checkShiprocketRecovery(
  row: Record<string, unknown> | null | undefined,
  order: Record<string, unknown> | null | undefined,
  eventCount = 0,
): RecoveryCheck {
  if (!row || row.provider !== "shiprocket") return NOT_STRANDED;
  if (defaultProviderName() !== "delhivery") return NOT_STRANDED;
  const no = (reason: string): RecoveryCheck => ({ stranded: true, eligible: false, reason });

  const realShipment =
    row.waybill || row.provider_order_id || row.provider_shipment_id || row.courier_id ||
    row.label_url || row.manifest_url || row.provider_order_created_at ||
    (row.pickup_status && row.pickup_status !== "not_requested") ||
    ["order_created", "awb_assigned", "booked", "cancel_failed"].includes(String(row.stage ?? ""));
  if (realShipment) {
    return no("This order has a real Shiprocket order or shipment. It stays with Shiprocket — manage it in the Shiprocket panel.");
  }
  if (eventCount > 0) return no("Shiprocket has sent tracking events for this shipment. It stays with Shiprocket.");
  if (row.stage === "booking") return no("A Shiprocket booking attempt is in progress or was interrupted — it may have reached Shiprocket. Check the Shiprocket panel.");

  const response = row.create_response as { code?: unknown } | null | undefined;
  const neverAttempted = response == null && (row.stage == null || row.stage === "");
  const refusedBeforeNetwork = response != null && typeof response === "object" && PRE_NETWORK_REFUSAL_CODES.has(String(response.code ?? ""));
  if (!neverAttempted && !refusedBeforeNetwork) {
    return no("An earlier attempt may have reached Shiprocket (its outcome isn't a refusal recorded before any call). Check the Shiprocket panel before doing anything.");
  }

  if (!order) return no("Order not found.");
  if (order.deleted_at) return no("The order is deleted — nothing to ship.");
  if (order.status === "cancelled" || order.fulfillment_status === "Cancelled") return no("The order is cancelled — nothing to ship.");

  return {
    stranded: true,
    eligible: true,
    reason: "Assigned to Shiprocket while it was the default, and never sent to Shiprocket. It can be moved to Delhivery (nothing is booked until you press “Send to Delhivery”).",
  };
}

async function eventCountFor(shipmentId: string): Promise<number> {
  const { data } = await supabaseAdmin.from("shipment_events").select("id").eq("shipment_id", shipmentId);
  return (data ?? []).length;
}

/** Every Shiprocket shipment row while Delhivery is the default, with its eligibility. */
export async function listStrandedShiprocketShipments() {
  if (defaultProviderName() !== "delhivery") return { defaultProvider: defaultProviderName(), items: [] };
  const { data: rows, error } = await supabaseAdmin.from("shipments").select("*").eq("provider", "shiprocket");
  if (error) throw new ApiError(500, error.message);
  const items = [];
  for (const row of rows ?? []) {
    const { data: order } = await supabaseAdmin
      .from("orders")
      .select("id, status, fulfillment_status, deleted_at, created_at, full_name")
      .eq("id", row.order_id as string)
      .maybeSingle();
    const check = checkShiprocketRecovery(row, order, await eventCountFor(row.id as string));
    items.push({
      orderId: row.order_id as string,
      orderCreatedAt: (order?.created_at as string) ?? null,
      customerName: (order?.full_name as string) ?? null,
      shipmentCreatedAt: (row.created_at as string) ?? null,
      stage: (row.stage as string) ?? null,
      lastError: (row.last_error as string) ?? null,
      eligible: check.eligible,
      reason: check.reason,
    });
  }
  return { defaultProvider: "delhivery" as const, items };
}

export const RECOVERY_REASON_MAX = 500;

/**
 * The admin's reason for a recovery: required, trimmed, at most
 * RECOVERY_REASON_MAX characters. Throws 400 otherwise. Enforced here, not
 * only in the admin panel.
 */
export function validateRecoveryReason(input: unknown): string {
  if (typeof input !== "string") throw new ApiError(400, "A reason is required to move this shipment to Delhivery.");
  const reason = input.trim();
  if (!reason) throw new ApiError(400, "A reason is required to move this shipment to Delhivery.");
  if (reason.length > RECOVERY_REASON_MAX) throw new ApiError(400, `The reason is too long (at most ${RECOVERY_REASON_MAX} characters).`);
  return reason;
}

/**
 * Moves one eligible stranded row to Delhivery. Books NOTHING and calls no
 * courier. Every condition is re-checked here and again in the UPDATE itself,
 * so a concurrent booking or webhook can't slip in between. Records who, when,
 * the admin's reason and the eligibility explanation at that moment.
 */
export async function recoverShipmentToDelhivery(orderId: string, actor: string, reasonInput: unknown): Promise<{ message: string }> {
  const reason = validateRecoveryReason(reasonInput);
  if (defaultProviderName() !== "delhivery") {
    throw new ApiError(409, "Shiprocket is the default courier — there is nothing to recover.");
  }
  const { data: row, error } = await supabaseAdmin.from("shipments").select("*").eq("order_id", orderId).maybeSingle();
  if (error) throw new ApiError(500, error.message);
  if (!row) throw new ApiError(404, "This order has no shipment record.");
  if (row.provider !== "shiprocket") throw new ApiError(409, "This order's shipment is not assigned to Shiprocket.");

  const { data: order } = await supabaseAdmin.from("orders").select("*").eq("id", orderId).maybeSingle();
  const check = checkShiprocketRecovery(row, order, await eventCountFor(row.id as string));
  if (!check.eligible) throw new ApiError(409, check.reason);

  const { data: job } = await supabaseAdmin.from("shipment_jobs").select("id, state").eq("order_id", orderId).eq("kind", "create").maybeSingle();
  if (job?.state === "running") throw new ApiError(409, "A booking attempt for this order is running right now. Try again in a minute.");

  const now = new Date().toISOString();
  const { data: moved, error: uErr } = await supabaseAdmin
    .from("shipments")
    .update({
      provider: "delhivery",
      status: "pending",
      stage: null,
      booking_started_at: null,
      last_error: null,
      recovered_from: "shiprocket",
      recovered_at: now,
      recovered_by: actor,
      recovered_reason: reason,
      recovered_eligibility_reason: check.reason,
      updated_at: now,
    })
    .eq("id", row.id as string)
    .eq("provider", "shiprocket")
    .is("waybill", null)
    .is("provider_order_id", null)
    .is("provider_shipment_id", null)
    .or("stage.is.null,stage.neq.booking")
    .select("id");
  if (uErr) {
    if (isMissingColumnError(uErr)) throw new ApiError(409, "Run supabase/shipping-v4.sql first (recovery columns are missing). Nothing was changed.");
    throw new ApiError(500, uErr.message);
  }
  if (!moved || moved.length !== 1) throw new ApiError(409, "The shipment changed while this was being checked. Reload and try again. Nothing was changed.");

  // The queued automatic retry would only try Shiprocket again; retire it.
  // (Even if something re-queued it, createShipmentForOrder refuses automatic
  // booking of a recovered row.)
  if (job?.state === "queued") {
    await supabaseAdmin
      .from("shipment_jobs")
      .update({ state: "dead", locked_at: null, last_error: "Moved from Shiprocket to Delhivery by an admin — book it with “Send to Delhivery”." })
      .eq("id", job.id as string)
      .eq("state", "queued");
  }

  console.log(`shipment recovery: order ${orderId} moved shiprocket -> delhivery by ${actor} at ${now}; nothing booked; reason: ${JSON.stringify(reason)}`);
  return { message: "Moved to Delhivery. Nothing was booked — press “Send to Delhivery” when you are ready to ship it." };
}
