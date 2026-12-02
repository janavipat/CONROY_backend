import { env } from "../config/env.js";
import { supabaseAdmin } from "./supabase.js";
import { maskedRecipient, recordWhatsappSend, sendWhatsappTemplate, whatsappSenderConfigured } from "./whatsapp.js";
import type { TrackingMilestone } from "./shipping/provider.js";

/**
 * WhatsApp notifications for the order lifecycle.
 *
 * Every state a shopper cares about — order placed, shipped, out for delivery,
 * delivered, cancelled, refund initiated, refund paid — sends one WhatsApp
 * message from the same business number OTP already uses, through an approved
 * "utility" template.
 *
 * Three rules hold for every send, and they are why this module exists rather
 * than a fetch() at each call site:
 *
 *  1. NEVER block or fail the caller. A shopper's checkout, a courier webhook
 *     and an admin status change must all succeed even when Meta is down, the
 *     template was renamed, or the shopper has no WhatsApp. Callers use
 *     `notifyOrderEvent(...)` without awaiting it and it never rejects.
 *  2. NEVER send the same event twice for the same order. Courier scans arrive
 *     more than once and admin screens fire duplicate PATCHes; the shopper
 *     should still get exactly one "Out for delivery". Enforced by a partial
 *     unique index on (order_id, event) over successful sends.
 *  3. ALWAYS leave a record. Every attempt — sent, failed or skipped — lands in
 *     `whatsapp_notifications` so support can answer "was the customer told?".
 */

/**
 * The lifecycle moments a customer is messaged about.
 *
 * The first seven have approved Meta templates. The Shiprocket tracking
 * moments below them (shipment created, picked up, in transit, delivery
 * exception) have NO approved template yet: in live delivery they are
 * recorded as skipped and never sent; under simulation they are recorded
 * with the message they would carry. Add a template name (env) once Meta
 * approves one and it starts sending, with no code change.
 */
export type OrderEvent =
  | "order_confirmed"
  | "order_shipped"
  | "order_out_for_delivery"
  | "order_delivered"
  | "order_cancelled"
  | "refund_initiated"
  | "refund_completed"
  | "shipment_created"
  | "order_picked_up"
  | "order_in_transit"
  | "order_delivery_exception";

/** Everything a template body can interpolate, resolved once per send. */
interface NotificationContext {
  /** The shopper's first name, or "there" when the order has no name. */
  name: string;
  /** Short human order reference — the first 8 chars of the id, uppercased. */
  orderRef: string;
  /** Order total actually billed (subtotal minus discount), e.g. "2,499". */
  amount: string;
  /** Currency code, e.g. "INR". */
  currency: string;
  /** Courier tracking number, or "" when there is no shipment yet. */
  waybill: string;
  /** Courier Shiprocket assigned (e.g. "Xpressbees Surface"), or "". */
  courierName: string;
  /** Public tracking page, or "". */
  trackingUrl: string;
  /** Cancellation reason, or "" when not a cancellation. */
  reason: string;
}

/** Stand-in values used to count a template's variables, and by the test send. */
const SAMPLE_CONTEXT: NotificationContext = {
  name: "there",
  orderRef: "CONROY01",
  amount: "1,999",
  currency: "INR",
  waybill: "1234567890",
  courierName: "Courier",
  trackingUrl: "https://shiprocket.co/tracking/1234567890",
  reason: "Changed my mind",
};

/**
 * Which template each event uses, and the ORDER of its body variables.
 *
 * The array a builder returns maps positionally onto the template's {{1}},
 * {{2}}, … — Meta rejects the whole send (error 132000) if the count doesn't
 * match the approved template exactly. `GET /api/admin/whatsapp/templates`
 * reads the live templates back from Meta and flags any mismatch here, so a
 * template edit is caught from the admin panel rather than in production.
 */
const TEMPLATES: Record<
  OrderEvent,
  {
    name: string;
    params: (c: NotificationContext) => string[];
    /** The message as the customer would read it — for the simulation log. */
    preview: (c: NotificationContext) => string;
  }
> = {
  // "Hi {{1}}, your CONROY order {{2}} is confirmed. Total {{3}}."
  order_confirmed: {
    name: env.WHATSAPP_TPL_ORDER_CONFIRMED,
    params: (c) => [c.name, c.orderRef, c.amount],
    preview: (c) => `Hi ${c.name}, your CONROY order ${c.orderRef} is confirmed. Total ${c.amount}.`,
  },
  // "Hi {{1}}, your CONROY order {{2}} has shipped. Tracking: {{3}}."
  // Sent when the AWB is generated — it is the "AWB generated" message.
  order_shipped: {
    name: env.WHATSAPP_TPL_ORDER_SHIPPED,
    params: (c) => [c.name, c.orderRef, c.waybill || "will be shared shortly"],
    preview: (c) => `Hi ${c.name}, your CONROY order ${c.orderRef} has shipped. Tracking: ${c.waybill || "will be shared shortly"}.`,
  },
  // "Hi {{1}}, your CONROY order {{2}} is out for delivery today."
  order_out_for_delivery: {
    name: env.WHATSAPP_TPL_ORDER_OUT_FOR_DELIVERY,
    params: (c) => [c.name, c.orderRef],
    preview: (c) => `Hi ${c.name}, your CONROY order ${c.orderRef} is out for delivery today.`,
  },
  // "Hi {{1}}, your CONROY order {{2}} has been delivered."
  order_delivered: {
    name: env.WHATSAPP_TPL_ORDER_DELIVERED,
    params: (c) => [c.name, c.orderRef],
    preview: (c) => `Hi ${c.name}, your CONROY order ${c.orderRef} has been delivered.`,
  },
  // "Hi {{1}}, your CONROY order {{2}} has been cancelled."
  order_cancelled: {
    name: env.WHATSAPP_TPL_ORDER_CANCELLED,
    params: (c) => [c.name, c.orderRef],
    preview: (c) => `Hi ${c.name}, your CONROY order ${c.orderRef} has been cancelled.`,
  },
  // "Hi {{1}}, the refund for order {{2}} of {{3}} has been initiated."
  refund_initiated: {
    name: env.WHATSAPP_TPL_REFUND_INITIATED,
    params: (c) => [c.name, c.orderRef, c.amount],
    preview: (c) => `Hi ${c.name}, the refund for order ${c.orderRef} of ${c.amount} has been initiated.`,
  },
  // "Hi {{1}}, your refund of {{3}} for order {{2}} is complete."
  refund_completed: {
    name: env.WHATSAPP_TPL_REFUND_COMPLETED,
    params: (c) => [c.name, c.orderRef, c.amount],
    preview: (c) => `Hi ${c.name}, your refund of ${c.amount} for order ${c.orderRef} is complete.`,
  },

  // ── Shiprocket tracking moments: no approved template yet ──────────────
  // Variables are proposed for when templates are submitted to Meta.
  shipment_created: {
    name: env.WHATSAPP_TPL_SHIPMENT_CREATED,
    params: (c) => [c.name, c.orderRef, c.courierName],
    preview: (c) => `Hi ${c.name}, your CONROY order ${c.orderRef} is packed and booked with ${c.courierName || "our courier"}.`,
  },
  order_picked_up: {
    name: env.WHATSAPP_TPL_ORDER_PICKED_UP,
    params: (c) => [c.name, c.orderRef, c.courierName, c.waybill],
    preview: (c) => `Hi ${c.name}, ${c.courierName || "the courier"} has picked up your CONROY order ${c.orderRef} (AWB ${c.waybill}). Track: ${c.trackingUrl}`,
  },
  order_in_transit: {
    name: env.WHATSAPP_TPL_ORDER_IN_TRANSIT,
    params: (c) => [c.name, c.orderRef, c.waybill, c.trackingUrl],
    preview: (c) => `Hi ${c.name}, your CONROY order ${c.orderRef} is on its way (AWB ${c.waybill}). Track: ${c.trackingUrl}`,
  },
  order_delivery_exception: {
    name: env.WHATSAPP_TPL_ORDER_DELIVERY_EXCEPTION,
    params: (c) => [c.name, c.orderRef, c.courierName],
    preview: (c) => `Hi ${c.name}, ${c.courierName || "the courier"} couldn't deliver your CONROY order ${c.orderRef}. They will try again — reply here if you need help.`,
  },
};

/** Every lifecycle event, including the ones without an approved template. */
export const ALL_ORDER_EVENTS = Object.keys(TEMPLATES) as OrderEvent[];

/**
 * Events that have a template configured — what the admin templates report
 * checks against Meta and the test button can send.
 */
export const ORDER_EVENTS = ALL_ORDER_EVENTS.filter((e) => TEMPLATES[e].name);

/** The template name + expected variable count for one event. */
export function templateSpec(event: OrderEvent): { name: string; variableCount: number } {
  const t = TEMPLATES[event];
  return { name: t.name, variableCount: t.params(SAMPLE_CONTEXT).length };
}

/** The language the notification templates were approved in. */
export function notifyLang(): string {
  return env.WHATSAPP_NOTIFY_LANG || env.WHATSAPP_TEMPLATE_LANG;
}

/** Messages are simulated (recorded, never sent) — the default outside production. */
export const notificationsSimulated = env.whatsappDelivery === "simulate";

/**
 * Lifecycle messaging is on unless disabled. Live delivery also needs a
 * configured sender; simulation needs nothing, because nothing is sent.
 */
export const notificationsEnabled =
  env.WHATSAPP_NOTIFY_ENABLED !== "false" && (notificationsSimulated || whatsappSenderConfigured);

/** Normalises a phone number to E.164, applying the default country code. */
function toE164(raw: string): string {
  const trimmed = raw.replace(/[^\d+]/g, "");
  if (trimmed.startsWith("+")) return trimmed;
  return `${env.OTP_DEFAULT_COUNTRY_CODE}${trimmed.replace(/^0+/, "")}`;
}

/** "Janavi Patel" to "Janavi". Blank/missing names fall back to "there". */
function firstName(full: unknown): string {
  const s = typeof full === "string" ? full.trim() : "";
  if (!s) return "there";
  return s.split(/\s+/)[0];
}

/** 1999 to "1,999". Indian grouping, no decimals (prices here are whole rupees). */
function formatAmount(value: unknown): string {
  const n = Number(value);
  if (!Number.isFinite(n)) return "0";
  return Math.round(n).toLocaleString("en-IN");
}

/** The order row shape this module reads. Only these columns are needed. */
interface OrderRow {
  id: string;
  phone?: string | null;
  ship_phone?: string | null;
  full_name?: string | null;
  ship_name?: string | null;
  subtotal?: number | null;
  discount?: number | null;
  currency?: string | null;
  cancel_reason?: string | null;
}

/** Extra values a call site knows that the order row doesn't carry. */
export interface NotifyOverrides {
  /** Courier tracking number, for the "shipped" message. */
  waybill?: string | null;
  /** Courier Shiprocket assigned, for tracking messages. */
  courierName?: string | null;
  /** Public tracking page, for tracking messages. */
  trackingUrl?: string | null;
  /** Refund amount, when it differs from the order total (partial refunds). */
  amount?: number | null;
}

/**
 * Loads the columns a notification needs. Uses select("*") so a database that
 * hasn't run every optional migration (discount, structured address) still
 * returns a usable row instead of erroring on a missing column.
 */
async function loadOrder(orderId: string): Promise<OrderRow | null> {
  const { data, error } = await supabaseAdmin
    .from("orders")
    .select("*")
    .eq("id", orderId)
    .maybeSingle();
  if (error) {
    console.warn(`WhatsApp notify: couldn't load order ${orderId}:`, error.message);
    return null;
  }
  return (data as OrderRow) ?? null;
}

function buildContext(order: OrderRow, overrides: NotifyOverrides): NotificationContext {
  const net = (order.subtotal ?? 0) - (order.discount ?? 0);
  const amount = overrides.amount ?? net;
  return {
    name: firstName(order.full_name ?? order.ship_name),
    orderRef: String(order.id).slice(0, 8).toUpperCase(),
    amount: formatAmount(amount),
    currency: order.currency ?? "INR",
    waybill: overrides.waybill ?? "",
    courierName: overrides.courierName ?? "",
    trackingUrl: overrides.trackingUrl ?? "",
    reason: order.cancel_reason ?? "",
  };
}

/**
 * Records the attempt. Best-effort in the strongest sense: a missing table
 * (whatsapp-notifications.sql not run yet) must not stop the customer being
 * messaged, so a write failure is logged and swallowed.
 *
 * @returns false when the row was rejected as a duplicate — the caller uses
 *          this as the idempotency check, since the unique index is the only
 *          race-free arbiter of "has this already been sent?".
 */
async function record(row: {
  order_id: string;
  event: OrderEvent;
  template: string;
  to_phone: string;
  status: "sent" | "failed" | "skipped" | "simulated";
  message_id?: string | null;
  error?: string | null;
  params?: string[] | null;
  /** Simulation only: the message text the customer would have received. */
  preview?: string | null;
}): Promise<boolean> {
  let { error } = await supabaseAdmin.from("whatsapp_notifications").insert(row);
  // shipping-v3.sql adds `preview`; without it, keep the record anyway.
  if (error && row.preview !== undefined && /preview/.test(error.message ?? "")) {
    const { preview: _preview, ...rest } = row;
    ({ error } = await supabaseAdmin.from("whatsapp_notifications").insert(rest));
  }
  if (!error) return true;

  // 23505 = unique violation, i.e. this event already went out for this order.
  if (error.code === "23505") return false;
  console.warn(`WhatsApp notify: log write failed (${row.event}):`, error.message);
  return true;
}

/**
 * Sends the WhatsApp message for one lifecycle event, exactly once per order.
 *
 * Never throws and never rejects — call it with `void` from a request handler.
 * A skipped send (messaging off, no phone on the order, already sent) is a
 * normal outcome, not an error.
 *
 * @param event     which lifecycle moment happened
 * @param order     the order id, or an already-loaded order row (saves a query)
 * @param overrides values the order row cannot supply, e.g. a waybill
 */
export async function notifyOrderEvent(
  event: OrderEvent,
  order: string | OrderRow,
  overrides: NotifyOverrides = {},
): Promise<void> {
  try {
    if (!notificationsEnabled) return;

    const row = typeof order === "string" ? await loadOrder(order) : order;
    if (!row?.id) return;

    const template = TEMPLATES[event];
    if (!template) return;

    const rawPhone = row.phone || row.ship_phone || "";
    if (!rawPhone) {
      await record({
        order_id: row.id,
        event,
        template: template.name || "(none)",
        to_phone: "",
        status: "skipped",
        error: "Order has no phone number.",
      });
      return;
    }

    const to = toE164(rawPhone);
    const context = buildContext(row, overrides);
    const params = template.params(context);

    // Simulation: record exactly what would be sent — recipient, template,
    // variables and the rendered text — and never contact Meta. The same
    // unique index (order_id, event) keeps it to one per order and event.
    if (notificationsSimulated) {
      const recorded = await record({
        order_id: row.id,
        event,
        template: template.name || "(no approved template)",
        to_phone: to,
        status: "simulated",
        params,
        preview: template.preview(context),
      });
      if (recorded) console.log(`WhatsApp [simulated] ${event} for order ${row.id}`);
      return;
    }

    if (!template.name) {
      // A tracking moment without an approved template: never sent live.
      await record({
        order_id: row.id,
        event,
        template: "(none)",
        to_phone: to,
        status: "skipped",
        error: "No approved WhatsApp template for this event.",
      });
      return;
    }

    // Claim the send BEFORE calling Meta: the unique index is what makes two
    // concurrent courier scans produce one message instead of two. A failed
    // send is rewritten to status 'failed' below, which the partial index
    // ignores, so a genuine retry is still possible.
    const claimed = await record({
      order_id: row.id,
      event,
      template: template.name,
      to_phone: to,
      status: "sent",
      params,
    });
    if (!claimed) return; // already notified

    try {
      const messageId = await sendWhatsappTemplate(to, template.name, notifyLang(), params);
      await supabaseAdmin
        .from("whatsapp_notifications")
        .update({ message_id: messageId })
        .eq("order_id", row.id)
        .eq("event", event)
        .eq("status", "sent");
      await recordWhatsappSend(messageId, "notification", to, template.name);
      console.log(`WhatsApp ${event} -> ${maskedRecipient(to)} (order ${row.id}) id=${messageId}`);
    } catch (sendErr) {
      const message = sendErr instanceof Error ? sendErr.message : String(sendErr);
      // Downgrade the claim so the index frees up and a retry can happen,
      // while keeping the failure visible in the log.
      await supabaseAdmin
        .from("whatsapp_notifications")
        .update({ status: "failed", error: message })
        .eq("order_id", row.id)
        .eq("event", event)
        .eq("status", "sent");
      console.error(`WhatsApp ${event} failed for order ${row.id}: ${message}`);
    }
  } catch (err) {
    // Last line of defence: a notification must never surface as a 500 on the
    // request that triggered it.
    console.error("WhatsApp notify: unexpected failure —", err);
  }
}

/**
 * Maps a courier tracking event onto the message the customer should get, or
 * null for internal-only states (label generated, manifest, hub scans …).
 * "Shipped" is not here: the shipped message goes out once, with the AWB,
 * when the booking completes (createShipment.ts).
 */
export function eventForScan(scan: { milestone?: TrackingMilestone; internalStatus: string }): OrderEvent | null {
  switch (scan.milestone) {
    case "picked_up":
      return "order_picked_up";
    case "in_transit":
      return "order_in_transit";
    case "out_for_delivery":
      return "order_out_for_delivery";
    case "delivered":
      return "order_delivered";
    case "delivery_exception":
      return "order_delivery_exception";
  }
  return scan.internalStatus === "Cancelled" ? "order_cancelled" : null;
}

/** Sends one event with sample values, for the admin "test message" button. */
export async function sendSampleNotification(event: OrderEvent, toRaw: string): Promise<string> {
  const template = TEMPLATES[event];
  return sendWhatsappTemplate(
    toE164(toRaw),
    template.name,
    notifyLang(),
    template.params(SAMPLE_CONTEXT),
  );
}
