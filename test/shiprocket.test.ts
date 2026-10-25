import "./helpers/env.js";
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { newWorld, startServer, api, type World } from "./helpers/world.js";
import { blocked } from "./helpers/net.js";
import { createShipmentForOrder } from "../src/services/shipping/createShipment.js";
import { pollActiveShipments } from "../src/services/shipping/poll.js";
import { chooseCourier, shiprocketPhone } from "../src/lib/shipping/providers/shiprocket/index.js";

/**
 * Shiprocket in SHIPROCKET_MODE=mock: the in-process fake API. No network.
 */

let server: Awaited<ReturnType<typeof startServer>>;
let w: World;
before(async () => (server = await startServer()));
after(async () => server.close());
beforeEach(() => (w = newWorld()));

const paths = () => w.shiprocket.calls.map((c) => `${c.method} ${c.path}`);
const count = (p: string) => w.shiprocket.calls.filter((c) => c.path === p).length;

test("COD booking: serviceability → order → AWB → pickup → label, all IDs stored", async () => {
  const order = w.seedOrder({ email: "" }, [
    { product_handle: "linen-ivory", title: "Men's Ivory Linen", size: "32", fit: "Straight fit", price: 1999, quantity: 1, sku: "linen-ivory-32" },
    { product_handle: "twill-navy", title: "Men's Navy Blue Cotton Twill", size: "30", fit: "Straight fit", price: 1699, quantity: 2 },
  ]);
  w.db.table("orders")[0].subtotal = 1999 + 2 * 1699;

  const out = await createShipmentForOrder(order.id as string, { provider: "shiprocket" });
  assert.equal(out.ok, true, out.message);
  assert.equal(out.provider, "shiprocket");
  assert.deepEqual(paths(), [
    "GET /v1/external/courier/serviceability/",
    "POST /v1/external/orders/create/adhoc",
    "POST /v1/external/courier/assign/awb",
    // No pickup request: SHIPROCKET_PICKUP_ENABLED defaults to off.
    "POST /v1/external/courier/generate/label",
  ]);

  const adhoc = w.shiprocket.calls.find((c) => c.path.endsWith("create/adhoc"))!.body as Record<string, any>;
  assert.equal(adhoc.order_id, order.id);
  assert.equal(adhoc.payment_method, "COD");
  assert.equal(adhoc.billing_phone, "9876543210");
  assert.equal(adhoc.billing_email, "orders@conroy.test", "fallback email when the shopper gave none");
  assert.deepEqual(adhoc.order_items.map((i: any) => i.sku), ["linen-ivory-32", "TW-NAVY"], "snapshot SKU, then product SKU");
  // Weight: 450 g + 2 × 650 g fallback; twill has no dimensions → default box.
  assert.equal(adhoc.weight, 1.75);
  assert.deepEqual([adhoc.length, adhoc.breadth, adhoc.height], [32, 26, 6]);
  assert.equal(adhoc.sub_total, 1999 + 2 * 1699);

  const [row] = w.db.rows("shipments");
  assert.equal(row.provider, "shiprocket");
  assert.ok(row.provider_order_id && row.provider_shipment_id);
  assert.match(String(row.waybill), /^SR/);
  assert.equal(row.courier_name, "Xpressbees Surface", "recommended courier");
  assert.equal(row.tracking_url, `https://shiprocket.co/tracking/${row.waybill}`);
  assert.match(String(row.label_url), /\.pdf$/);
  assert.equal(row.stage, "awb_assigned", "booked up to the AWB; pickup is a separate opt-in");
  assert.equal(w.db.rows("orders")[0].fulfillment_status, "Manifested");
  assert.equal(w.delhivery.creates.length, 0);
  assert.equal(blocked.length, 0, "no real network");
});

test("verified prepaid order books as Prepaid; unverified 'paid' is refused before any API call", async () => {
  const good = w.seedOrder({ status: "paid", razorpay_payment_id: "pay_OK", payment_provider: "razorpay" });
  const ok = await createShipmentForOrder(good.id as string, { provider: "shiprocket" });
  assert.equal(ok.ok, true, ok.message);
  const adhoc = w.shiprocket.calls.find((c) => c.path.endsWith("create/adhoc"))!.body as Record<string, any>;
  assert.equal(adhoc.payment_method, "Prepaid");

  w.shiprocket.calls.length = 0;
  const forged = w.seedOrder({ status: "paid", razorpay_payment_id: null });
  const refused = await createShipmentForOrder(forged.id as string, { provider: "shiprocket" });
  assert.equal(refused.ok, false);
  assert.equal(refused.classification, "permanent");
  assert.equal(w.shiprocket.calls.length, 0);
});

test("unserviceable pincode fails permanently BEFORE creating a Shiprocket order", async () => {
  w.shiprocket.unserviceable.add("380009");
  const order = w.seedOrder();
  const out = await createShipmentForOrder(order.id as string, { provider: "shiprocket" });
  assert.equal(out.ok, false);
  assert.equal(out.classification, "permanent");
  assert.equal(count("/v1/external/orders/create/adhoc"), 0);
});

test("duplicate requests: concurrent bookings create exactly one Shiprocket order", async () => {
  const order = w.seedOrder();
  const results = await Promise.all([1, 2, 3].map(() => createShipmentForOrder(order.id as string, { provider: "shiprocket" })));
  assert.equal(count("/v1/external/orders/create/adhoc"), 1);
  assert.equal(results.filter((r) => r.ok && !r.alreadyShipped).length, 1);
  assert.ok(results.every((r) => r.ok || r.classification === "transient"));
});

test("retry after an AWB failure resumes from the stored order — no second Shiprocket order", async () => {
  const order = w.seedOrder();
  w.shiprocket.failNext("/courier/assign/awb", { status: 500, body: { message: "Internal error" } });
  const first = await createShipmentForOrder(order.id as string, { provider: "shiprocket" });
  assert.equal(first.ok, false);
  assert.equal(first.classification, "transient");
  const [row] = w.db.rows("shipments");
  assert.ok(row.provider_order_id, "progress kept");
  assert.equal(row.stage, "order_created");

  const second = await createShipmentForOrder(order.id as string);
  assert.equal(second.ok, true, second.message);
  assert.equal(count("/v1/external/orders/create/adhoc"), 1);
});

test("retry after a lost create reply adopts the existing Shiprocket order (findExisting)", async () => {
  const order = w.seedOrder();
  // A previous attempt reached Shiprocket but its reply never came back.
  w.shiprocket.failNext("/orders/create/adhoc", "network");
  const first = await createShipmentForOrder(order.id as string, { provider: "shiprocket" });
  assert.equal(first.ok, false);
  // Simulate the order having been created anyway by that attempt.
  await w.shiprocket.transport({
    method: "POST",
    path: "/v1/external/orders/create/adhoc",
    body: { ...(w.shiprocket.calls.find((c) => c.path.endsWith("create/adhoc"))!.body as object) },
  });
  const creates = count("/v1/external/orders/create/adhoc");

  const second = await createShipmentForOrder(order.id as string);
  assert.equal(second.ok, true, second.message);
  assert.equal(count("/v1/external/orders/create/adhoc"), creates, "no new order created on retry");
  assert.equal(w.shiprocket.orders.size, 1);
});

test("cancellation race: a cancel during booking cancels the courier booking and the order stays Cancelled", async () => {
  const order = w.seedOrder();
  let cancelCall: Promise<unknown> | undefined;
  w.shiprocket.delayNext("/courier/assign/awb", 300, () => {
    cancelCall = api(server.url, "PATCH", `/orders/${order.id}/cancel`, { token: w.token(), body: { reason: "Changed my mind" } });
  });

  const out = await createShipmentForOrder(order.id as string, { provider: "shiprocket" });
  const cancelRes = (await cancelCall) as { status: number };

  assert.equal(cancelRes.status, 200, "customer cancel succeeded while booking was in flight");
  assert.equal(out.ok, false);
  assert.equal(out.classification, "permanent");
  assert.equal(count("/v1/external/orders/cancel"), 1, "courier booking cancelled immediately");
  const [o] = w.db.rows("orders");
  assert.equal(o.fulfillment_status, "Cancelled", "never overwritten to Manifested");
  assert.equal(w.db.rows("shipments")[0].status, "Cancelled");
});

test("customer cancel of a booked Shiprocket order cancels at Shiprocket (not Delhivery)", async () => {
  const order = w.seedOrder();
  await createShipmentForOrder(order.id as string, { provider: "shiprocket" });
  const res = await api(server.url, "PATCH", `/orders/${order.id}/cancel`, { token: w.token(), body: { reason: "Changed my mind" } });
  assert.equal(res.status, 200);
  assert.equal(count("/v1/external/orders/cancel"), 1);
  assert.equal(w.delhivery.cancels.length, 0);
  assert.equal(w.db.rows("shipments")[0].status, "Cancelled");
});

test("cancel after pickup is refused (409) and nothing changes", async () => {
  const order = w.seedOrder();
  await createShipmentForOrder(order.id as string, { provider: "shiprocket" });
  const awb = String(w.db.rows("shipments")[0].waybill);
  w.shiprocket.setStatus(awb, 42, "PICKED UP");
  const res = await api(server.url, "PATCH", `/orders/${order.id}/cancel`, { token: w.token(), body: { reason: "Changed my mind" } });
  assert.equal(res.status, 409);
  assert.equal(w.db.rows("orders")[0].fulfillment_status, "Manifested");
});

/* ── Webhooks ───────────────────────────────────────────────────────────── */

async function bookedAwb() {
  const order = w.seedOrder();
  await createShipmentForOrder(order.id as string, { provider: "shiprocket" });
  return String(w.db.rows("shipments")[0].waybill);
}

function srEvent(awb: string, id: number, label: string, ts: string) {
  return { awb, current_status: label, current_status_id: id, shipment_status: label, shipment_status_id: id, current_timestamp: ts, order_id: "x", sr_order_id: 1, scans: [] };
}

test("webhook: x-api-key required; retries de-duplicated; out-of-order ignored", async () => {
  const awb = await bookedAwb();
  const transit = srEvent(awb, 18, "IN TRANSIT", "24 10 2026 10:00:00");

  const bad = await api(server.url, "POST", "/webhooks/courier/ship-events", { body: transit, headers: { "x-api-key": "wrong" } });
  assert.equal(bad.status, 401);
  assert.equal(w.db.rows("shipment_events").length, 0);

  for (let i = 0; i < 3; i++) {
    const r = await api(server.url, "POST", "/webhooks/courier/ship-events", { body: transit, headers: { "x-api-key": "sr-hook-token" } });
    assert.equal(r.status, 200);
  }
  assert.equal(w.db.rows("shipment_events").length, 1, "retries de-duplicated");
  assert.equal(w.db.rows("orders")[0].fulfillment_status, "Shipped");

  await api(server.url, "POST", "/webhooks/courier/ship-events", { body: srEvent(awb, 17, "OUT FOR DELIVERY", "25 10 2026 09:00:00"), headers: { "x-api-key": "sr-hook-token" } });
  await api(server.url, "POST", "/webhooks/courier/ship-events", { body: srEvent(awb, 18, "IN TRANSIT", "24 10 2026 18:00:00"), headers: { "x-api-key": "sr-hook-token" } });
  assert.equal(w.db.rows("orders")[0].fulfillment_status, "Out For Delivery");
});

test("webhook: a final status is applied only once Shiprocket's tracking confirms it", async () => {
  const awb = await bookedAwb();
  const delivered = srEvent(awb, 7, "DELIVERED", "26 10 2026 12:00:00");

  // Tracking still says "pickup booked": a (possibly forged) Delivered is recorded, not applied.
  await api(server.url, "POST", "/webhooks/courier/ship-events", { body: delivered, headers: { "x-api-key": "sr-hook-token" } });
  assert.equal(w.db.rows("orders")[0].fulfillment_status, "Manifested");

  // Once the courier really reports it, the poll applies it.
  w.shiprocket.setStatus(awb, 7, "DELIVERED", "2026-10-26 12:00:00");
  const polled = await pollActiveShipments();
  assert.equal(polled.applied, 1);
  assert.equal(w.db.rows("orders")[0].fulfillment_status, "Delivered");
});

test("webhook for a Shiprocket AWB never touches a Delhivery shipment with the same number", async () => {
  const order = w.seedOrder({ fulfillment_status: "Manifested" });
  w.db.seed("shipments", [{ order_id: order.id, ref_no: order.id, provider: "delhivery", waybill: "SAME123", status: "Manifested" }]);
  const res = await api(server.url, "POST", "/webhooks/courier/ship-events", { body: srEvent("SAME123", 18, "IN TRANSIT", "24 10 2026 10:00:00"), headers: { "x-api-key": "sr-hook-token" } });
  assert.equal(res.body.unmatched, true);
  assert.equal(w.db.rows("orders")[0].fulfillment_status, "Manifested");
});

/* ── Serviceability, courier selection, helpers ─────────────────────────── */

test("admin serviceability lists couriers with rates (read-only)", async () => {
  const res = await api(server.url, "GET", "/admin/shipping/serviceability?pincode=380009&cod=true&provider=shiprocket", { headers: { "x-admin-key": "test-admin-key" } });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.serviceable, true);
  assert.equal(res.body.data.couriers.length, 3);
  assert.equal(count("/v1/external/orders/create/adhoc"), 0);
});

test("courier selection policies", () => {
  const couriers = [
    { courierId: "43", courierName: "A", rate: 74, estimatedDays: 5, codAvailable: true },
    { courierId: "51", courierName: "B", rate: 61, estimatedDays: 6, codAvailable: true },
    { courierId: "24", courierName: "C", rate: 139, estimatedDays: 2, codAvailable: false },
  ];
  assert.equal(chooseCourier(couriers, "51", false, "recommended")?.courierId, "51");
  assert.equal(chooseCourier(couriers, "51", false, "cheapest")?.courierId, "51");
  assert.equal(chooseCourier(couriers, "51", false, "fastest")?.courierId, "24");
  assert.equal(chooseCourier(couriers, "51", true, "fastest")?.courierId, "43", "COD excludes non-COD couriers");
  assert.equal(chooseCourier(couriers, "51", false, "fixed", "43")?.courierId, "43");
  assert.equal(chooseCourier(couriers, "51", false, "fixed", "99"), null);
  assert.equal(shiprocketPhone("+91 98765-43210"), "9876543210");
});
