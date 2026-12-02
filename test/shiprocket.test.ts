import "./helpers/env.js";
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { newWorld, startServer, api, SHIP_EMAIL, type World } from "./helpers/world.js";
import { blocked } from "./helpers/net.js";
import { env } from "../src/config/env.js";
import { createShipmentForOrder } from "../src/services/shipping/createShipment.js";
import { runMaintenancePass } from "../src/services/cron.js";
import { enqueueCreateShipmentJob } from "../src/services/shipping/jobs.js";
import { chooseCourier } from "../src/lib/shipping/providers/shiprocket/index.js";

/**
 * Shiprocket booking (SHIPROCKET_MODE=mock: the in-process fake API, no
 * network) through the real application code and the in-memory test DB.
 */

let server: Awaited<ReturnType<typeof startServer>>;
let w: World;
before(async () => (server = await startServer()));
after(async () => server.close());
beforeEach(() => (w = newWorld()));

const admin = { "x-admin-key": "test-admin-key" };
const paths = () => w.shiprocket.calls.map((c) => `${c.method} ${c.path}`);
const count = (p: string) => w.shiprocket.calls.filter((c) => c.path === p).length;

const TWO_PRODUCTS = [
  { product_handle: "linen-ivory", title: "Men's Ivory Linen", size: "32", fit: "Straight fit", price: 1999, quantity: 1, sku: "linen-ivory-32" },
  { product_handle: "twill-navy", title: "Men's Navy Blue Cotton Twill", size: "30", fit: "Straight fit", price: 1699, quantity: 2 },
];

/* ── The booking sequence ───────────────────────────────────────────────── */

test("booking follows the documented sequence and stores every Shiprocket detail", async () => {
  const order = w.seedOrder({ subtotal: 1999 + 2 * 1699, discount: 300 }, TWO_PRODUCTS);
  const out = await createShipmentForOrder(order.id as string);
  assert.equal(out.ok, true, out.message);
  assert.equal(out.provider, "shiprocket");
  assert.deepEqual(paths(), [
    "GET /v1/external/courier/serviceability/",
    "POST /v1/external/orders/create/adhoc",
    "POST /v1/external/courier/assign/awb",
    "POST /v1/external/courier/generate/label",
    "POST /v1/external/courier/generate/pickup",
    "POST /v1/external/manifests/generate",
  ]);

  const svc = w.shiprocket.calls[0].query!;
  assert.equal(svc.weight, "1.550", "real parcel weight: 450 + 2×520 g products + 3 bags × 20 g (test fixture)");
  assert.deepEqual([svc.length, svc.breadth, svc.height], [32, 26, 9], "the measured 3-bag parcel (test fixture)");

  const [row] = w.db.rows("shipments");
  assert.equal(row.provider, "shiprocket");
  assert.ok(row.provider_order_id && row.provider_shipment_id);
  assert.match(String(row.waybill), /^MOCK/, "simulated AWBs are unmistakable");
  assert.equal(row.courier_name, "Xpressbees Surface", "recommended courier");
  assert.equal(row.courier_id, "51");
  assert.equal(row.tracking_url, `https://shiprocket.co/tracking/${row.waybill}`);
  assert.match(String(row.label_url), /\/dev\/shiprocket-mock\/label\/MOCK.+\.pdf$/);
  assert.match(String(row.manifest_url), /\/dev\/shiprocket-mock\/manifest\//);
  assert.equal(row.declared_g, 1550);
  assert.deepEqual([row.package_length_cm, row.package_breadth_cm, row.package_height_cm, row.package_box], [32, 26, 9, "poly-bag×3"]);
  assert.equal(row.shipping_charge, 61, "the chosen courier's quoted rate");
  assert.equal(row.actual_weight_g, 500, "applied weight reported at AWB assignment");
  assert.equal(row.pickup_status, "requested");
  assert.ok(row.pickup_token);
  // Shiprocket's India-time date is stored as a real instant (ISO, UTC).
  assert.match(String(row.pickup_scheduled_at), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.000Z$/);
  assert.ok(Math.abs(Date.parse(String(row.pickup_scheduled_at)) - Date.now()) < 120_000, "not shifted by 5½ hours");
  assert.equal(row.stage, "booked");
  assert.equal(w.db.rows("orders")[0].fulfillment_status, "Manifested");
  assert.equal(blocked.length, 0, "no real network");
});

test("payload mapping: SKUs, quantities, prices, discount, customer — from the order and product records", async () => {
  const order = w.seedOrder({ subtotal: 1999 + 2 * 1699, discount: 300, status: "cod_pending" }, TWO_PRODUCTS);
  await createShipmentForOrder(order.id as string);
  const [p] = w.srCreates();
  assert.equal(p.order_id, order.id, "the existing CONROY order id — no new order number");
  assert.deepEqual(
    p.order_items.map((i: any) => [i.sku, i.units, i.selling_price]),
    [["linen-ivory-32", 1, 1999], ["TW-NAVY", 2, 1699]],
    "snapshot SKU, then product SKU; units and unit price from order_items",
  );
  assert.equal(p.total_discount, 300);
  assert.equal(p.sub_total, 1999 + 2 * 1699 - 300);
  assert.equal(p.payment_method, "COD");
  assert.equal(p.billing_customer_name, "Asha");
  assert.equal(p.billing_last_name, "Patel");
  assert.equal(p.billing_email, SHIP_EMAIL);
  assert.equal(p.billing_phone, 9876543210);
  assert.equal(p.billing_pincode, 380009);
  assert.equal(p.shipping_is_billing, true);
});

test("an order without its own email uses the customer's account email — never a substitute", async () => {
  const order = w.seedOrder({ email: "" });
  const out = await createShipmentForOrder(order.id as string);
  assert.equal(out.ok, true, out.message);
  assert.equal(w.srCreates()[0].billing_email, SHIP_EMAIL);

  w.db.table("users").length = 0;
  const noEmail = w.seedOrder({ email: "" });
  const refused = await createShipmentForOrder(noEmail.id as string);
  assert.equal(refused.ok, false);
  assert.equal(refused.classification, "permanent");
  assert.match(refused.message, /email is missing/);
});

/* ── Refused before any Shiprocket call ─────────────────────────────────── */

test("missing package weight or packaging stops the booking with no Shiprocket call", async () => {
  w.db.table("products").find((p) => p.handle === "twill-navy")!.weight_g = null;
  const order = w.seedOrder({ subtotal: 1999 + 2 * 1699 }, TWO_PRODUCTS);
  const out = await createShipmentForOrder(order.id as string);
  assert.equal(out.ok, false);
  assert.equal(out.classification, "permanent");
  assert.match(out.message, /weight .* not set for: Men's Navy Blue Cotton Twill/);
  assert.equal(w.shiprocket.calls.length, 0);
  const [row] = w.db.rows("shipments");
  assert.equal(row.status, "failed");
  assert.match(String(row.last_error), /weight/);
});

test("invalid PIN code / phone / currency are refused before any Shiprocket call", async () => {
  const badPin = w.seedOrder({ ship_pincode: "38000" });
  const r1 = await createShipmentForOrder(badPin.id as string);
  assert.match(r1.message, /PIN code "38000"/);
  const badPhone = w.seedOrder({ ship_phone: "12345" });
  const r2 = await createShipmentForOrder(badPhone.id as string);
  assert.match(r2.message, /10-digit/);
  const usd = w.seedOrder({ currency: "USD" });
  const r3 = await createShipmentForOrder(usd.id as string);
  assert.match(r3.message, /INR/);
  for (const r of [r1, r2, r3]) assert.equal(r.classification, "permanent");
  assert.equal(w.shiprocket.calls.length, 0);
});

test("missing structured address → permanent refusal, nothing sent", async () => {
  const o = w.seedOrder({ ship_line1: null, ship_pincode: null });
  const r = await createShipmentForOrder(o.id as string);
  assert.equal(r.ok, false);
  assert.equal(r.classification, "permanent");
  assert.equal(w.shiprocket.calls.length, 0);
});

/* ── Payment state ──────────────────────────────────────────────────────── */

test("verified prepaid order books as Prepaid; unverified, failed or cancelled payments never ship", async () => {
  const good = w.seedOrder({ status: "paid", razorpay_payment_id: "pay_OK", payment_provider: "razorpay" });
  assert.equal((await createShipmentForOrder(good.id as string)).ok, true);
  assert.equal(w.srCreates()[0].payment_method, "Prepaid");

  w.shiprocket.calls.length = 0;
  for (const o of [
    w.seedOrder({ status: "paid", razorpay_payment_id: null }),
    w.seedOrder({ status: "payment_failed" }),
    w.seedOrder({ status: "pending" }),
    w.seedOrder({ status: "cancelled", fulfillment_status: "Cancelled" }),
  ]) {
    const r = await createShipmentForOrder(o.id as string);
    assert.equal(r.ok, false, `status ${o.status} must not ship`);
    assert.equal(r.classification, "permanent");
  }
  assert.equal(w.shiprocket.calls.length, 0);
});

/* ── Serviceability ─────────────────────────────────────────────────────── */

test("unserviceable PIN code fails permanently BEFORE a Shiprocket order is created", async () => {
  w.shiprocket.unserviceable.add("380009");
  const order = w.seedOrder();
  const out = await createShipmentForOrder(order.id as string);
  assert.equal(out.ok, false);
  assert.equal(out.classification, "permanent");
  assert.match(out.message, /No courier can deliver to 380009/);
  assert.equal(count("/v1/external/orders/create/adhoc"), 0);
});

test("admin serviceability lists couriers with rates (read-only, needs a weight)", async () => {
  const res = await api(server.url, "GET", "/admin/shipping/serviceability?pincode=380009&cod=true&weightG=510", { headers: admin });
  assert.equal(res.status, 200);
  assert.equal(res.body.provider, "shiprocket");
  assert.equal(res.body.data.couriers.length, 3);
  const noWeight = await api(server.url, "GET", "/admin/shipping/serviceability?pincode=380009", { headers: admin });
  assert.equal(noWeight.status, 422, "no default weight is assumed");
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
});

/* ── Duplicates and retries ─────────────────────────────────────────────── */

test("duplicate requests: concurrent bookings create exactly one Shiprocket order", async () => {
  const order = w.seedOrder();
  const results = await Promise.all([1, 2, 3].map(() => createShipmentForOrder(order.id as string)));
  assert.equal(count("/v1/external/orders/create/adhoc"), 1);
  assert.equal(results.filter((r) => r.ok && !r.alreadyShipped).length, 1);
  assert.ok(results.every((r) => r.ok || r.classification === "transient"));
  const again = await createShipmentForOrder(order.id as string);
  assert.equal(again.alreadyShipped, true, "an order with an AWB is reported, never re-booked");
  assert.equal(count("/v1/external/orders/create/adhoc"), 1);
});

test("the queued job, the immediate attempt and the cron can't double-book", async () => {
  const order = w.seedOrder();
  await enqueueCreateShipmentJob(order.id as string);
  await enqueueCreateShipmentJob(order.id as string); // unique (order_id, kind)
  await Promise.all([runMaintenancePass(), createShipmentForOrder(order.id as string)]);
  await runMaintenancePass();
  assert.equal(count("/v1/external/orders/create/adhoc"), 1);
});

test("retry after an AWB failure resumes from the stored Shiprocket order", async () => {
  const order = w.seedOrder();
  w.shiprocket.failNext("/courier/assign/awb", { status: 500, body: { message: "Internal error" } });
  const first = await createShipmentForOrder(order.id as string);
  assert.equal(first.ok, false);
  assert.equal(first.classification, "transient");
  const [row] = w.db.rows("shipments");
  assert.ok(row.provider_order_id, "progress kept");
  assert.equal(row.stage, "order_created");

  const second = await createShipmentForOrder(order.id as string);
  assert.equal(second.ok, true, second.message);
  assert.equal(count("/v1/external/orders/create/adhoc"), 1);
});

test("retry after a lost create reply adopts the existing Shiprocket order", async () => {
  const order = w.seedOrder();
  w.shiprocket.failNext("/orders/create/adhoc", "network");
  const first = await createShipmentForOrder(order.id as string);
  assert.equal(first.ok, false);
  // The order was created anyway by that attempt.
  await w.shiprocket.transport({ method: "POST", path: "/v1/external/orders/create/adhoc", body: { ...w.srCreates()[0] } });
  const creates = count("/v1/external/orders/create/adhoc");

  const second = await createShipmentForOrder(order.id as string);
  assert.equal(second.ok, true, second.message);
  assert.equal(count("/v1/external/orders/create/adhoc"), creates, "no new order created on retry");
  assert.equal(w.shiprocket.orders.size, 1);
});

test("a booking abandoned mid-flight is re-checked at Shiprocket before re-booking", async () => {
  const o = w.seedOrder();
  const first = await createShipmentForOrder(o.id as string);
  assert.equal(first.ok, true);
  // Our row is rolled back to "claimed 10 minutes ago, never finished".
  Object.assign(w.db.table("shipments")[0], { waybill: null, stage: "booking", booking_started_at: new Date(Date.now() - 10 * 60_000).toISOString() });
  const creates = count("/v1/external/orders/create/adhoc");
  const r = await createShipmentForOrder(o.id as string);
  assert.equal(r.ok, true, r.message);
  assert.match(r.message, /Recovered/);
  assert.equal(count("/v1/external/orders/create/adhoc"), creates, "no second Shiprocket order");
});

test("label, pickup and manifest failures don't undo the AWB — each is retryable from admin", async () => {
  const order = w.seedOrder();
  w.shiprocket.failNext("/courier/generate/label", { status: 500, body: { message: "label service down" } });
  w.shiprocket.failNext("/courier/generate/pickup", { status: 400, body: { message: "Pickup not available" } });
  const out = await createShipmentForOrder(order.id as string);
  assert.equal(out.ok, true, out.message);
  let [row] = w.db.rows("shipments");
  assert.ok(row.waybill);
  assert.equal(row.label_url ?? null, null);
  assert.equal(row.pickup_status, "failed");
  assert.equal(row.stage, "awb_assigned");

  const label = await api(server.url, "POST", `/admin/orders/${order.id}/shipment/label`, { headers: admin });
  assert.equal(label.status, 200, JSON.stringify(label.body));
  const pickup = await api(server.url, "POST", `/admin/orders/${order.id}/shipment/pickup`, { headers: admin });
  assert.equal(pickup.status, 200, JSON.stringify(pickup.body));
  [row] = w.db.rows("shipments");
  assert.match(String(row.label_url), /label/);
  assert.match(String(row.manifest_url), /manifest/);
  assert.equal(row.pickup_status, "requested");
  assert.equal(row.stage, "booked");
});

test("the simulated label PDF downloads; unknown AWBs 404", async () => {
  const order = w.seedOrder();
  await createShipmentForOrder(order.id as string);
  const awb = String(w.db.rows("shipments")[0].waybill);
  const res = await fetch(`${server.url}/dev/shiprocket-mock/label/${awb}.pdf`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "application/pdf");
  const pdf = Buffer.from(await res.arrayBuffer()).toString("latin1");
  assert.ok(pdf.startsWith("%PDF-1.4"));
  assert.match(pdf, /NOT A REAL SHIPMENT/);
  assert.equal((await fetch(`${server.url}/dev/shiprocket-mock/label/REAL123.pdf`)).status, 404);
});

/* ── Cancellation ───────────────────────────────────────────────────────── */

test("cancellation race: a cancel during booking cancels the Shiprocket booking; the order stays Cancelled", async () => {
  const order = w.seedOrder();
  let cancelCall: Promise<unknown> | undefined;
  w.shiprocket.delayNext("/courier/assign/awb", 300, () => {
    cancelCall = api(server.url, "PATCH", `/orders/${order.id}/cancel`, { token: w.token(), body: { reason: "Changed my mind" } });
  });
  const out = await createShipmentForOrder(order.id as string);
  const cancelRes = (await cancelCall) as { status: number };
  assert.equal(cancelRes.status, 200);
  assert.equal(out.ok, false);
  assert.equal(out.classification, "permanent");
  assert.equal(count("/v1/external/orders/cancel"), 1, "courier booking cancelled immediately");
  assert.equal(w.db.rows("orders")[0].fulfillment_status, "Cancelled");
  assert.equal(w.db.rows("shipments")[0].status, "Cancelled");
});

test("customer cancel of a booked order cancels at Shiprocket; after pickup it is refused (409)", async () => {
  const a = w.seedOrder();
  await createShipmentForOrder(a.id as string);
  const res = await api(server.url, "PATCH", `/orders/${a.id}/cancel`, { token: w.token(), body: { reason: "Changed my mind" } });
  assert.equal(res.status, 200);
  assert.equal(count("/v1/external/orders/cancel"), 1);
  assert.equal(w.db.rows("shipments").find((s) => s.order_id === a.id)!.status, "Cancelled");

  const b = w.seedOrder();
  await createShipmentForOrder(b.id as string);
  const awb = String(w.db.rows("shipments").find((s) => s.order_id === b.id)!.waybill);
  w.shiprocket.setStatus(awb, 42, "PICKED UP");
  const late = await api(server.url, "PATCH", `/orders/${b.id}/cancel`, { token: w.token(), body: { reason: "Changed my mind" } });
  assert.equal(late.status, 409);
  assert.equal(w.db.rows("orders").find((o) => o.id === b.id)!.fulfillment_status, "Manifested");
});

test("cancel flags are withdrawn when the order write fails", async () => {
  const o = w.seedOrder();
  w.db.seed("shipments", [{ order_id: o.id, ref_no: o.id, provider: "shiprocket", status: "pending", stage: "booking", booking_started_at: new Date().toISOString() }]);
  w.db.failNext("orders", "update", { code: "XX000", message: "injected" }, 2);
  const res = await api(server.url, "PATCH", `/orders/${o.id}/cancel`, { token: w.token(), body: { reason: "Changed my mind" } });
  assert.equal(res.status, 500);
  assert.equal(w.db.rows("shipments")[0].cancel_requested_at, null);
});

/* ── Admin ──────────────────────────────────────────────────────────────── */

test("admin order detail shows every shipment field; there is no courier choice", async () => {
  const order = w.seedOrder();
  const create = await api(server.url, "POST", `/admin/orders/${order.id}/shipment`, { headers: admin, body: { provider: "delhivery" } });
  assert.equal(create.status, 200, JSON.stringify(create.body));
  assert.equal(create.body.data.provider, "shiprocket", "a provider in the body is ignored");

  const res = await api(server.url, "GET", `/admin/orders/${order.id}`, { headers: admin });
  const s = res.body.data.shipment;
  assert.equal(s.provider, "shiprocket");
  assert.equal(s.providerLabel, "Shiprocket");
  for (const k of ["shiprocketOrderId", "shipmentId", "courierName", "courierId", "awb", "trackingUrl", "labelUrl", "manifestUrl", "pickupStatus", "status"]) {
    assert.ok(s[k], `shipment.${k}`);
  }
  assert.equal(s.packageWeightG, 470, "450 g product + one 20 g bag (test fixture)");
  assert.deepEqual(s.packageDimensionsCm, { length: 30, breadth: 25, height: 3 });
  assert.equal(s.shippingCharge, 61);

  const list = await api(server.url, "GET", "/admin/orders", { headers: admin });
  assert.equal(list.body.data[0].shipment.awb, s.awb);
});

test("cron isolation: a payment-reconciliation failure never stops shipment jobs", async () => {
  const o = w.seedOrder();
  await enqueueCreateShipmentJob(o.id as string);
  w.db.failNext("payment_intents", "select", { code: "XX000", message: "reconcile exploded" }, 5);
  const out = await runMaintenancePass();
  assert.equal(out.payments.ok, false, "reported, not thrown");
  assert.equal(out.shipments.ok, true);
  assert.equal(out.processed, 1);
  assert.equal(w.srCreates().length, 1);
  const res = await api(server.url, "GET", "/jobs/shipment/run", { headers: { Authorization: "Bearer cron-test" } });
  assert.equal(res.status, 200);
});

test("mock mode is never used for a real customer: production + mock refuses to book", async () => {
  const flags = env as unknown as { shiprocketMockBlocked: boolean };
  flags.shiprocketMockBlocked = true;
  try {
    const out = await createShipmentForOrder(w.seedOrder().id as string);
    assert.equal(out.ok, false);
    assert.match(out.message, /not allowed to book shipments in production/);
    assert.equal(w.shiprocket.calls.length, 0);
  } finally {
    flags.shiprocketMockBlocked = false;
  }
});
