import "./helpers/env.js";
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { newWorld, startServer, api, CUSTOMER, type World } from "./helpers/world.js";
import { blocked, outbound } from "./helpers/net.js";
import { createShipmentForOrder } from "../src/services/shipping/createShipment.js";
import { pollActiveShipments } from "../src/services/shipping/poll.js";

/**
 * Tracking: the Shiprocket webhook (official sample shape), the reconciliation
 * poll, order-status synchronisation and the simulated WhatsApp messages.
 */

let server: Awaited<ReturnType<typeof startServer>>;
let w: World;
before(async () => (server = await startServer()));
after(async () => server.close());
beforeEach(() => (w = newWorld()));

const HOOK = { "x-api-key": "sr-hook-token" };
const admin = { "x-admin-key": "test-admin-key" };

/** Settles fire-and-forget notifications. */
const settle = () => new Promise((r) => setTimeout(r, 50));

async function booked() {
  const order = w.seedOrder();
  const out = await createShipmentForOrder(order.id as string);
  assert.equal(out.ok, true, out.message);
  const row = w.db.rows("shipments")[0];
  return { orderId: order.id as string, awb: String(row.waybill), courier: String(row.courier_name), trackingUrl: String(row.tracking_url) };
}

/** A webhook body shaped like the docs' sample. */
function hook(awb: string, id: number, label: string, ts: string, extra: Record<string, unknown> = {}) {
  return {
    awb, courier_name: "Xpressbees Surface", current_status: label, current_status_id: id, shipment_status: label, shipment_status_id: id,
    current_timestamp: ts, order_id: "x", sr_order_id: 1,
    scans: [{ date: ts, status: "X", activity: `${label} - scan`, location: "Ahmedabad Hub", "sr-status": String(id), "sr-status-label": label }],
    ...extra,
  };
}

const post = (body: unknown, headers: Record<string, string> = HOOK) =>
  api(server.url, "POST", "/webhooks/courier/ship-events", { body, headers });

const fulfillment = () => w.db.rows("orders")[0].fulfillment_status;
const notifications = () => w.db.rows("whatsapp_notifications");

/* ── Authentication + payload validation ───────────────────────────────── */

test("webhook auth: missing or wrong x-api-key is rejected and nothing is recorded", async () => {
  const { awb } = await booked();
  for (const headers of [{}, { "x-api-key": "wrong" }] as Record<string, string>[]) {
    const r = await post(hook(awb, 18, "IN TRANSIT", "24 10 2026 10:00:00"), headers);
    assert.equal(r.status, 401);
  }
  assert.equal(w.db.rows("shipment_events").length, 0);
  assert.equal(fulfillment(), "Manifested");
});

test("invalid payloads get 200 (Shiprocket must not retry) and are logged, never applied", async () => {
  await booked();
  for (const body of [{}, { awb: "X" }, { awb: "X", shipment_status_id: 18 }, { shipment_status_id: 18, current_timestamp: "24 10 2026 10:00:00" }, []]) {
    const r = await post(body);
    assert.equal(r.status, 200);
  }
  assert.equal(w.db.rows("shipment_events").length, 0);
  assert.ok(w.db.rows("courier_webhook_log").every((l) => l.note === "unrecognized payload"));
  assert.equal(fulfillment(), "Manifested");
});

test("an event for an unknown AWB is recorded as unmatched and changes nothing", async () => {
  await booked();
  const r = await post(hook("NOT-OURS-1", 18, "IN TRANSIT", "24 10 2026 10:00:00"));
  assert.equal(r.body.unmatched, true);
  assert.equal(fulfillment(), "Manifested");
});

/* ── Duplicates, ordering, transitions ──────────────────────────────────── */

test("duplicate webhooks are recorded once; status and messages move once", async () => {
  const { awb } = await booked();
  const transit = hook(awb, 18, "IN TRANSIT", "24 10 2026 10:00:00");
  for (let i = 0; i < 3; i++) assert.equal((await post(transit)).status, 200);
  await settle();
  assert.equal(w.db.rows("shipment_events").length, 1);
  assert.equal(fulfillment(), "Shipped");
  assert.equal(notifications().filter((n) => n.event === "order_in_transit").length, 1);
});

test("out-of-order: an older event arriving late is recorded but changes nothing", async () => {
  const { awb } = await booked();
  await post(hook(awb, 17, "OUT FOR DELIVERY", "25 10 2026 09:00:00"));
  const late = await post(hook(awb, 42, "PICKED UP", "24 10 2026 08:00:00"));
  await settle();
  assert.equal(late.body.stale, true);
  assert.equal(fulfillment(), "Out For Delivery");
  assert.equal(w.db.rows("shipment_events").length, 2, "kept as evidence");
  assert.equal(notifications().some((n) => n.event === "order_picked_up"), false, "no late 'picked up' message");
});

test("invalid transition: a lower-rank status never undoes a delivered order", async () => {
  const { awb } = await booked();
  w.shiprocket.setStatus(awb, 7, "DELIVERED", "2026-10-26 12:00:00");
  await post(hook(awb, 7, "DELIVERED", "26 10 2026 12:00:00"));
  assert.equal(fulfillment(), "Delivered");
  const r = await post(hook(awb, 18, "IN TRANSIT", "27 10 2026 10:00:00"));
  assert.equal(r.body.rejected, true);
  assert.equal(fulfillment(), "Delivered");
});

test("a final status is applied only once Shiprocket's tracking confirms it", async () => {
  const { awb } = await booked();
  await post(hook(awb, 7, "DELIVERED", "26 10 2026 12:00:00"));
  assert.equal(fulfillment(), "Manifested", "an unconfirmed (possibly forged) Delivered is not applied");
  assert.equal(w.db.rows("shipment_events").length, 0, "nor does it occupy the dedupe slot");

  w.shiprocket.setStatus(awb, 7, "DELIVERED", "2026-10-26 12:00:00");
  const polled = await pollActiveShipments();
  assert.equal(polled.applied, 1);
  assert.equal(fulfillment(), "Delivered");
  assert.equal(w.db.rows("shipments")[0].stage, "closed");
});

test("poll catches up missed events and skips closed shipments", async () => {
  const a = await booked();
  const b = w.seedOrder();
  await createShipmentForOrder(b.id as string);
  w.shiprocket.setStatus(a.awb, 42, "PICKED UP", "2026-10-24 08:00:00");
  w.shiprocket.setStatus(a.awb, 18, "IN TRANSIT", "2026-10-24 18:00:00");
  w.shiprocket.setStatus(a.awb, 7, "DELIVERED", "2026-10-26 12:00:00");
  const first = await pollActiveShipments(10);
  assert.equal(first.polled, 2);
  assert.equal(w.db.rows("orders").find((o) => o.id === a.orderId)!.fulfillment_status, "Delivered");
  const second = await pollActiveShipments(10);
  assert.equal(second.polled, 1, "the delivered one is no longer polled");
});

/* ── Order status synchronisation + shipment record ────────────────────── */

test("the full journey moves the order and the shipment record forward step by step", async () => {
  const { awb } = await booked();
  const steps: [number, string, string, string][] = [
    [42, "PICKED UP", "24 10 2026 08:00:00", "Shipped"],
    [18, "IN TRANSIT", "24 10 2026 18:00:00", "Shipped"],
    [17, "OUT FOR DELIVERY", "26 10 2026 09:00:00", "Out For Delivery"],
  ];
  for (const [id, label, ts, expected] of steps) {
    await post(hook(awb, id, label, ts));
    assert.equal(fulfillment(), expected, label);
  }
  w.shiprocket.setStatus(awb, 7, "DELIVERED", "2026-10-26 13:00:00");
  await post(hook(awb, 7, "DELIVERED", "26 10 2026 13:00:00"));
  assert.equal(fulfillment(), "Delivered");
  const [row] = w.db.rows("shipments");
  assert.equal(row.pickup_status, "picked_up");
  assert.equal(row.last_tracking_status, "DELIVERED");
  assert.equal(row.last_tracking_at, "2026-10-26T07:30:00.000Z");
  assert.equal(row.stage, "closed");

  const detail = await api(server.url, "GET", `/admin/orders/${row.order_id}`, { headers: admin });
  assert.deepEqual(detail.body.data.shipmentEvents.map((e: any) => e.status), ["PICKED UP", "IN TRANSIT", "OUT FOR DELIVERY", "DELIVERED"]);
});

test("delivery exception (NDR) is applied and the customer is told once", async () => {
  const { awb } = await booked();
  await post(hook(awb, 18, "IN TRANSIT", "24 10 2026 18:00:00"));
  await post(hook(awb, 21, "UNDELIVERED", "26 10 2026 15:00:00"));
  await post(hook(awb, 21, "UNDELIVERED", "27 10 2026 15:00:00"));
  await settle();
  assert.equal(fulfillment(), "Attempt Failed");
  assert.equal(notifications().filter((n) => n.event === "order_delivery_exception").length, 1);
});

/* ── WhatsApp simulation ────────────────────────────────────────────────── */

test("WhatsApp: every moment simulated once, to the right customer, with order, courier, AWB and link — nothing sent", async () => {
  const { orderId, awb, courier, trackingUrl } = await booked();
  await post(hook(awb, 42, "PICKED UP", "24 10 2026 08:00:00"));
  await post(hook(awb, 18, "IN TRANSIT", "24 10 2026 18:00:00"));
  await post(hook(awb, 18, "IN TRANSIT", "25 10 2026 07:00:00")); // a second in-transit scan
  await post(hook(awb, 17, "OUT FOR DELIVERY", "26 10 2026 09:00:00"));
  w.shiprocket.setStatus(awb, 7, "DELIVERED", "2026-10-26 13:00:00");
  await post(hook(awb, 7, "DELIVERED", "26 10 2026 13:00:00"));
  await post(hook(awb, 7, "DELIVERED", "26 10 2026 13:00:00")); // retry
  await settle();

  const log = notifications();
  assert.deepEqual(
    log.map((n) => n.event).sort(),
    // order_confirmed: a Shiprocket order is confirmed once Shiprocket accepts it.
    ["order_confirmed", "order_delivered", "order_in_transit", "order_out_for_delivery", "order_picked_up", "order_shipped", "shipment_created"],
    "one per moment, no duplicates",
  );
  assert.ok(log.every((n) => n.status === "simulated"));
  assert.ok(log.every((n) => n.to_phone === CUSTOMER), "the order's own customer");
  const ref = orderId.slice(0, 8).toUpperCase();
  assert.ok(log.every((n) => String(n.preview).includes(ref)), "the right order number");

  const shipped = log.find((n) => n.event === "order_shipped")!;
  assert.equal(shipped.template, "conroy_order_shipped", "the existing approved template");
  assert.deepEqual(shipped.params, ["Asha", ref, awb]);
  const pickedUp = log.find((n) => n.event === "order_picked_up")!;
  assert.match(String(pickedUp.preview), new RegExp(courier));
  assert.match(String(pickedUp.preview), new RegExp(awb));
  assert.ok(String(log.find((n) => n.event === "order_in_transit")!.preview).includes(trackingUrl));
  assert.equal(pickedUp.template, "(no approved template)");

  assert.equal(outbound.filter((r) => r.url.host.includes("facebook")).length, 0, "nothing went to Meta");
  assert.equal(blocked.length, 0);

  const viaAdmin = await api(server.url, "GET", `/admin/orders/${orderId}/notifications`, { headers: admin });
  assert.equal(viaAdmin.status, 200);
});

test("order confirmation is simulated at checkout", async () => {
  const res = await api(server.url, "POST", "/orders", {
    token: w.token(),
    body: { paymentMethod: "cod", email: "asha.patel@example.test", items: [{ productHandle: "linen-ivory", size: "32", quantity: 1 }], shipAddress: { name: "Asha Patel", phone: "+919876543210", line1: "12 Test Street", city: "Ahmedabad", state: "Gujarat", pincode: "380009" } },
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  await settle();
  assert.ok(notifications().some((n) => n.event === "order_confirmed" && n.status === "simulated"));
});
