import "./helpers/env.js";
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { newWorld, startServer, api, type World } from "./helpers/world.js";
import { env } from "../src/config/env.js";
import { createShipmentForOrder } from "../src/services/shipping/createShipment.js";
import { pollActiveShipments } from "../src/services/shipping/poll.js";
import { runMaintenancePass } from "../src/services/cron.js";
import { enqueueCreateShipmentJob } from "../src/services/shipping/jobs.js";

/**
 * Shipping edge cases from the pre-deployment review, plus the Shiprocket
 * pickup switch, eligibility validation, polling and cron isolation.
 */

let server: Awaited<ReturnType<typeof startServer>>;
let w: World;
before(async () => (server = await startServer()));
after(async () => {
  (env as { shiprocketPickupEnabled: boolean }).shiprocketPickupEnabled = false;
  await server.close();
});
beforeEach(() => (w = newWorld()));
const admin = { "x-admin-key": "test-admin-key" };
const count = (p: string) => w.shiprocket.calls.filter((c) => c.path === p).length;

/* ── Pickup ─────────────────────────────────────────────────────────────── */

test("pickup is requested only when SHIPROCKET_PICKUP_ENABLED, or explicitly via the admin API", async () => {
  const a = w.seedOrder();
  await createShipmentForOrder(a.id as string, { provider: "shiprocket" });
  assert.equal(count("/v1/external/courier/generate/pickup"), 0);

  const res = await api(server.url, "POST", `/admin/orders/${a.id}/shipment/pickup`, { headers: admin });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(count("/v1/external/courier/generate/pickup"), 1);
  assert.equal(w.db.rows("shipments")[0].stage, "booked");

  (env as { shiprocketPickupEnabled: boolean }).shiprocketPickupEnabled = true;
  const b = w.seedOrder();
  await createShipmentForOrder(b.id as string, { provider: "shiprocket" });
  assert.equal(count("/v1/external/courier/generate/pickup"), 2);
  (env as { shiprocketPickupEnabled: boolean }).shiprocketPickupEnabled = false;
});

test("admin pickup for a Delhivery shipment is refused (Delhivery schedules at booking)", async () => {
  const o = w.seedOrder();
  await createShipmentForOrder(o.id as string);
  const res = await api(server.url, "POST", `/admin/orders/${o.id}/shipment/pickup`, { headers: admin });
  assert.equal(res.status, 400);
});

/* ── Eligibility / mapping validation ───────────────────────────────────── */

test("invalid delivery phone, pincode or non-INR currency are refused before any Shiprocket call", async () => {
  const badPhone = w.seedOrder({ ship_phone: "12345" });
  const r1 = await createShipmentForOrder(badPhone.id as string, { provider: "shiprocket" });
  assert.equal(r1.ok, false);
  assert.equal(r1.classification, "permanent");
  assert.match(r1.message, /10-digit/);

  const usd = w.seedOrder({ currency: "USD" });
  const r2 = await createShipmentForOrder(usd.id as string, { provider: "shiprocket" });
  assert.match(r2.message, /INR/);
  assert.equal(count("/v1/external/orders/create/adhoc"), 0);
});

test("missing structured address → permanent refusal, nothing sent to any courier", async () => {
  const o = w.seedOrder({ ship_line1: null, ship_pincode: null });
  const r = await createShipmentForOrder(o.id as string, { provider: "shiprocket" });
  assert.equal(r.ok, false);
  assert.equal(r.classification, "permanent");
  assert.equal(w.shiprocket.calls.length + w.delhivery.creates.length, 0);
});

/* ── Duplicate-shipment edge cases ──────────────────────────────────────── */

test("a booking abandoned mid-flight (stale 'booking' claim) is re-checked at the courier before re-booking", async () => {
  const o = w.seedOrder();
  // The killed attempt did create the Shiprocket order and AWB…
  await w.shiprocket.transport({ method: "POST", path: "/v1/external/orders/create/adhoc", body: {
    order_id: o.id, order_date: "2026-10-25 10:00", pickup_location: "Primary", billing_customer_name: "A", billing_address: "x", billing_city: "y",
    billing_pincode: "380009", billing_state: "GJ", billing_country: "India", billing_email: "a@b.c", billing_phone: "9876543210",
    order_items: [{ name: "n", sku: "s", units: 1, selling_price: 1 }], payment_method: "COD", sub_total: 1, length: 1, breadth: 1, height: 1, weight: 1,
  } });
  const [srOrder] = [...w.shiprocket.orders.values()];
  await w.shiprocket.transport({ method: "POST", path: "/v1/external/courier/assign/awb", body: { shipment_id: srOrder.shipmentId, courier_id: 51 } });
  // …but our row was left at stage 'booking', claimed 10 minutes ago.
  w.db.seed("shipments", [{ order_id: o.id, ref_no: o.id, provider: "shiprocket", status: "pending", stage: "booking", booking_started_at: new Date(Date.now() - 10 * 60_000).toISOString() }]);
  const creates = count("/v1/external/orders/create/adhoc");

  const r = await createShipmentForOrder(o.id as string);
  assert.equal(r.ok, true, r.message);
  assert.match(r.message, /Recovered/);
  assert.equal(count("/v1/external/orders/create/adhoc"), creates, "no second Shiprocket order");
});

test("admin courier switch: refused while Delhivery actually holds a booking (adopted instead)", async () => {
  const o = w.seedOrder();
  w.db.seed("shipments", [{ order_id: o.id, ref_no: o.id, provider: "delhivery", waybill: null, status: "failed" }]);
  w.delhivery.existingByRef.set(o.id as string, "DLVHIDDEN1");
  const r = await createShipmentForOrder(o.id as string, { provider: "shiprocket" });
  assert.equal(r.ok, true, r.message);
  assert.equal(r.provider, "delhivery");
  assert.equal(w.db.rows("shipments")[0].waybill, "DLVHIDDEN1");
  assert.equal(w.shiprocket.calls.length, 0, "never double-booked at Shiprocket");
});

test("admin courier switch: refused while a booking is in flight", async () => {
  const o = w.seedOrder();
  w.db.seed("shipments", [{ order_id: o.id, ref_no: o.id, provider: "delhivery", status: "pending", stage: "booking", booking_started_at: new Date().toISOString() }]);
  const r = await createShipmentForOrder(o.id as string, { provider: "shiprocket" });
  assert.equal(r.ok, false);
  assert.match(r.message, /in progress/);
});

test("cancel flags are withdrawn when the order write fails, so the booking isn't cancelled at the courier", async () => {
  const o = w.seedOrder();
  w.db.seed("shipments", [{ order_id: o.id, ref_no: o.id, provider: "shiprocket", status: "pending", stage: "booking", booking_started_at: new Date().toISOString() }]);
  w.db.failNext("orders", "update", { code: "XX000", message: "injected" }, 2);
  const res = await api(server.url, "PATCH", `/orders/${o.id}/cancel`, { token: w.token(), body: { reason: "Changed my mind" } });
  assert.equal(res.status, 500);
  assert.equal(w.db.rows("shipments")[0].cancel_requested_at, null);
});

/* ── Poll ───────────────────────────────────────────────────────────────── */

test("poll skips closed shipments and rotates through active ones", async () => {
  const a = w.seedOrder();
  const b = w.seedOrder();
  await createShipmentForOrder(a.id as string, { provider: "shiprocket" });
  await createShipmentForOrder(b.id as string, { provider: "shiprocket" });
  const [rowA] = w.db.rows("shipments").filter((s) => s.order_id === a.id);
  w.shiprocket.setStatus(String(rowA.waybill), 7, "DELIVERED", "2026-10-26 12:00:00");

  const first = await pollActiveShipments(10);
  assert.equal(first.polled, 2);
  assert.equal(w.db.rows("shipments").find((s) => s.order_id === a.id)!.stage, "closed");
  const second = await pollActiveShipments(10);
  assert.equal(second.polled, 1, "the delivered one is no longer polled");
});

/* ── Cron isolation ─────────────────────────────────────────────────────── */

test("a payment-reconciliation failure never stops Delhivery shipment jobs", async () => {
  const o = w.seedOrder();
  await enqueueCreateShipmentJob(o.id as string);
  w.db.failNext("payment_intents", "select", { code: "XX000", message: "reconcile exploded" }, 5);

  const out = await runMaintenancePass();
  assert.equal(out.payments.ok, false, "reported, not thrown");
  assert.equal(out.shipments.ok, true);
  assert.equal(out.processed, 1);
  assert.equal(w.delhivery.creates.length, 1, "the Delhivery job still ran");

  // Same through the cron endpoint.
  const res = await api(server.url, "GET", "/jobs/shipment/run", { headers: { Authorization: "Bearer cron-test" } });
  assert.equal(res.status, 200);
});

/* ── Webhook log ────────────────────────────────────────────────────────── */

test("rejected tracking-webhook calls don't store the caller's body", async () => {
  const big = { junk: "x".repeat(5000) };
  const res = await api(server.url, "POST", "/webhooks/courier/ship-events", { body: big, headers: { "x-api-key": "nope" } });
  assert.equal(res.status, 401);
  const [log] = w.db.rows("courier_webhook_log");
  assert.equal(log.authenticated, false);
  assert.equal(JSON.stringify(log.payload).includes("xxxx"), false);
});
