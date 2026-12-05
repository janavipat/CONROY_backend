import "./helpers/env-production-defaults.js";
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { newWorld, startServer, api, CUSTOMER, SHIP_ADDRESS, SHIP_EMAIL, type World } from "./helpers/world.js";
import { blocked, resetNet } from "./helpers/net.js";
import { DelhiveryStub, SHIPROCKET_HOST, requestsTo } from "./helpers/delhiveryStub.js";
import { env } from "../src/config/env.js";
import { createShipmentForOrder } from "../src/services/shipping/createShipment.js";
import { pollActiveShipments } from "../src/services/shipping/poll.js";

/**
 * Dual courier, this release's production configuration
 * (SHIPPING_PROVIDER_DEFAULT and SHIPROCKET_AUTO_BOOKING unset):
 *
 *  - NEW orders go to Shiprocket. The automatic step (COD on save, prepaid
 *    only after payment verification) creates the Shiprocket order only; the
 *    admin chooses the courier → AWB → label / pickup / manifest.
 *  - EXISTING Delhivery shipments stay with Delhivery: tracking, webhook,
 *    cancellation and retry all go to Delhivery (stubbed host).
 *  - A shipment's courier never changes by itself, and a Shiprocket failure
 *    never falls back to Delhivery.
 *
 * Shiprocket is the in-process mock; Delhivery the stub at
 * https://delhivery-api.test. net.ts blocks every other host.
 */

let server: Awaited<ReturnType<typeof startServer>>;
let w: World;
let dl: DelhiveryStub;
before(async () => (server = await startServer()));
after(async () => server.close());
beforeEach(() => {
  w = newWorld();
  dl = new DelhiveryStub().install();
  resetNet();
});

const admin = { "x-admin-key": "test-admin-key" };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const creates = () => w.shiprocket.calls.filter((c) => c.path === "/v1/external/orders/create/adhoc").length;
const awbCalls = () => w.shiprocket.calls.filter((c) => c.path === "/v1/external/courier/assign/awb");
const shipment = (orderId: string) => w.db.rows("shipments").find((s) => s.order_id === orderId);
async function until(fn: () => unknown, label: string) {
  for (let i = 0; i < 200; i++) {
    if (fn()) return;
    await wait(20);
  }
  assert.fail(`timed out waiting for: ${label}`);
}
const CART = [{ productHandle: "linen-ivory", size: "32", quantity: 1 }];

function delhiveryShipment(waybill: string | null, extra: Record<string, unknown> = {}, orderExtra: Record<string, unknown> = {}) {
  const order = w.seedOrder({ fulfillment_status: waybill ? "Manifested" : "Pending", ...orderExtra });
  const [row] = w.db.seed("shipments", [
    {
      order_id: order.id,
      ref_no: order.id,
      provider: "delhivery",
      waybill,
      status: waybill ? "Manifested" : "failed",
      create_response: waybill ? { success: true } : { success: false },
      declared_g: 650,
      ...extra,
    },
  ]);
  return { order, row };
}

/* ── Configuration ──────────────────────────────────────────────────────── */

test("defaults: Shiprocket for new shipments; automatic step = create the Shiprocket order only", () => {
  assert.equal(env.SHIPPING_PROVIDER_DEFAULT, "shiprocket");
  assert.equal(env.SHIPROCKET_AUTO_BOOKING, "order");
});

/* ── New orders → Shiprocket ────────────────────────────────────────────── */

test("COD: saving the order creates the Shiprocket order automatically — no AWB, no Delhivery, no second order on retry", async () => {
  const res = await api(server.url, "POST", "/orders", {
    token: w.token(CUSTOMER),
    body: { paymentMethod: "cod", email: SHIP_EMAIL, phone: CUSTOMER, items: CART, shipAddress: SHIP_ADDRESS },
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const id = res.body.data.id as string;
  await until(() => shipment(id)?.provider_order_id, "Shiprocket order");
  const s = shipment(id)!;
  assert.equal(s.provider, "shiprocket");
  assert.equal(s.stage, "order_created");
  assert.equal(s.waybill ?? null, null);
  assert.equal(awbCalls().length, 0);

  const again = await createShipmentForOrder(id);
  assert.equal(again.ok, true, again.message);
  assert.equal(creates(), 1, "never a second Shiprocket order");
  assert.deepEqual(dl.requests(), [], "Delhivery never contacted for a new order");
  assert.deepEqual(blocked, []);
});

test("prepaid: nothing goes to any courier before payment verification; after it, one Shiprocket order", async () => {
  const start = await api(server.url, "POST", "/payments/razorpay/order", {
    token: w.token(CUSTOMER),
    body: { items: CART, email: SHIP_EMAIL, phone: CUSTOMER, shipAddress: SHIP_ADDRESS, fullName: SHIP_ADDRESS.name },
  });
  assert.ok(start.status < 300, JSON.stringify(start.body));
  await wait(100);
  assert.equal(creates(), 0, "no Shiprocket order for an unpaid checkout");
  assert.equal(w.db.rows("shipments").length, 0);

  const rp = start.body.orderId as string;
  const pay = w.razorpay.pay(rp);
  const v = await api(server.url, "POST", "/payments/razorpay/verify", {
    token: w.token(CUSTOMER),
    body: { razorpayOrderId: rp, razorpayPaymentId: pay.id, razorpaySignature: w.razorpay.sign(rp, pay.id), shipAddress: SHIP_ADDRESS, email: SHIP_EMAIL },
  });
  assert.ok(v.status < 300, JSON.stringify(v.body));
  const o = w.db.rows("orders")[0];
  await until(() => shipment(o.id as string)?.provider_order_id, "Shiprocket order after verification");
  assert.equal(shipment(o.id as string)!.provider, "shiprocket");
  assert.equal(creates(), 1);
  const created = w.shiprocket.calls.find((c) => c.path === "/v1/external/orders/create/adhoc")!.body as Record<string, unknown>;
  assert.equal(created.payment_method, "Prepaid");
  assert.deepEqual(dl.requests(), []);
});

test("Shiprocket failure: order kept with a clear error, NEVER sent to Delhivery; an admin retry after the fix uses Shiprocket", async () => {
  for (const p of w.db.table("products")) p.weight_g = null;
  const order = w.seedOrder();
  const out = await createShipmentForOrder(order.id as string);
  assert.equal(out.ok, false);
  assert.match(out.message, /weight/i);
  assert.ok(w.db.rows("orders").find((o) => o.id === order.id), "order kept");
  assert.notEqual(shipment(order.id as string)?.provider, "delhivery");
  const adminFail = await api(server.url, "POST", `/admin/orders/${order.id}/shipment`, { headers: admin });
  assert.equal(adminFail.status, 422);
  assert.deepEqual(dl.requests(), [], "no silent fallback to Delhivery");

  for (const p of w.db.table("products")) p.weight_g = 450;
  const retry = await api(server.url, "POST", `/admin/orders/${order.id}/shipment`, { headers: admin });
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.equal(shipment(order.id as string)!.provider, "shiprocket");
  assert.deepEqual(dl.requests(), []);
});

test("Shiprocket refused (production + mock): order kept, never sent to Delhivery, the fake answers nothing", async () => {
  const flags = env as unknown as { shiprocketMockBlocked: boolean };
  flags.shiprocketMockBlocked = true;
  try {
    const order = w.seedOrder();
    const out = await createShipmentForOrder(order.id as string);
    assert.equal(out.ok, false);
    assert.ok(w.db.rows("orders").find((o) => o.id === order.id), "order kept");
    assert.notEqual(shipment(order.id as string)?.provider, "delhivery");
    const quotes = await api(server.url, "GET", `/admin/orders/${order.id}/shipment/couriers`, { headers: admin });
    assert.equal(quotes.status, 422);
    assert.equal(w.shiprocket.calls.length, 0, "the fake answered nothing");
    assert.deepEqual(dl.requests(), []);
    assert.deepEqual(blocked, []);
  } finally {
    flags.shiprocketMockBlocked = false;
  }
});

/* ── Admin: Shiprocket courier choice and AWB ───────────────────────────── */

test("admin: courier quotes for THIS order's parcel (real weight + measured size), read-only", async () => {
  const order = w.seedOrder();
  await createShipmentForOrder(order.id as string);
  const before = w.shiprocket.calls.length;
  const res = await api(server.url, "GET", `/admin/orders/${order.id}/shipment/couriers`, { headers: admin });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const d = res.body.data;
  assert.equal(d.weightG, 470, "450 g product + one 20 g bag (test fixture)");
  assert.deepEqual(d.dimensionsCm, { length: 30, breadth: 25, height: 3 });
  assert.equal(d.cod, true);
  assert.ok(d.couriers.length >= 2);
  assert.ok(d.couriers.every((c: { codAvailable: boolean }) => c.codAvailable), "COD order: COD couriers only");
  const after = w.shiprocket.calls.slice(before).map((c) => `${c.method} ${c.path}`);
  assert.deepEqual(after, ["GET /v1/external/courier/serviceability/"], "nothing created");
});

test("admin: assign the chosen courier → AWB on the EXISTING Shiprocket order; repeat is idempotent", async () => {
  const order = w.seedOrder();
  await createShipmentForOrder(order.id as string);
  const srOrder = shipment(order.id as string)!.provider_order_id;

  const res = await api(server.url, "POST", `/admin/orders/${order.id}/shipment/awb`, { headers: admin, body: { courierId: "24" } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const s = shipment(order.id as string)!;
  assert.ok(s.waybill);
  assert.equal(s.provider_order_id, srOrder, "same Shiprocket order");
  assert.equal(String(s.courier_id), "24");
  assert.equal(creates(), 1, "no second Shiprocket order");
  assert.equal(awbCalls().length, 1);
  assert.equal((awbCalls()[0].body as Record<string, unknown>).courier_id, 24);

  const again = await api(server.url, "POST", `/admin/orders/${order.id}/shipment/awb`, { headers: admin, body: { courierId: "43" } });
  assert.equal(again.status, 200);
  assert.match(again.body.message, /Already has AWB/);
  assert.equal(awbCalls().length, 1, "never a second AWB");
  assert.deepEqual(dl.requests(), []);
});

test("admin: an unavailable courier is refused (COURIER_UNAVAILABLE); the Shiprocket order stays ready for another choice", async () => {
  const order = w.seedOrder();
  await createShipmentForOrder(order.id as string);
  const res = await api(server.url, "POST", `/admin/orders/${order.id}/shipment/awb`, { headers: admin, body: { courierId: "999" } });
  assert.equal(res.status, 422);
  assert.equal(awbCalls().length, 0);
  const s = shipment(order.id as string)!;
  assert.equal(s.waybill ?? null, null);
  assert.equal(s.provider, "shiprocket");
  assert.ok(s.provider_order_id, "Shiprocket order kept");

  const ok = await api(server.url, "POST", `/admin/orders/${order.id}/shipment/awb`, { headers: admin, body: { courierId: "51" } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(creates(), 1);
  assert.deepEqual(dl.requests(), []);
});

test("admin: AWB refused while Shiprocket booking is switched off; invalid courier ids rejected; nothing sent", async () => {
  const order = w.seedOrder();
  await createShipmentForOrder(order.id as string);
  const bad = await api(server.url, "POST", `/admin/orders/${order.id}/shipment/awb`, { headers: admin, body: { courierId: "abc" } });
  assert.equal(bad.status, 422);
  assert.equal(awbCalls().length, 0);
  const mode = env.SHIPROCKET_MODE;
  env.SHIPROCKET_MODE = "off";
  try {
    const before = w.shiprocket.calls.length;
    const res = await api(server.url, "POST", `/admin/orders/${order.id}/shipment/awb`, { headers: admin, body: { courierId: "51" } });
    assert.equal(res.status, 422);
    assert.equal(w.shiprocket.calls.length, before, "nothing sent");
    assert.deepEqual(dl.requests(), [], "and no fallback");
  } finally {
    env.SHIPROCKET_MODE = mode;
  }
});

test("admin: label, pickup, manifest and tracking on a Shiprocket AWB go to Shiprocket", async () => {
  const order = w.seedOrder();
  await createShipmentForOrder(order.id as string);
  await api(server.url, "POST", `/admin/orders/${order.id}/shipment/awb`, { headers: admin, body: { courierId: "51" } });
  const label = await api(server.url, "POST", `/admin/orders/${order.id}/shipment/label`, { headers: admin });
  assert.equal(label.status, 200, JSON.stringify(label.body));
  const pickup = await api(server.url, "POST", `/admin/orders/${order.id}/shipment/pickup`, { headers: admin });
  assert.equal(pickup.status, 200, JSON.stringify(pickup.body));
  const manifest = await api(server.url, "POST", `/admin/orders/${order.id}/shipment/manifest`, { headers: admin });
  assert.equal(manifest.status, 200, JSON.stringify(manifest.body));
  const track = await api(server.url, "GET", `/admin/orders/${order.id}/shipment/track`, { headers: admin });
  assert.equal(track.status, 200);
  assert.equal(track.body.data.provider, "shiprocket");
  assert.deepEqual(dl.requests(), []);
});

test("admin: cancelling a Shiprocket order cancels it with Shiprocket, never Delhivery", async () => {
  const order = w.seedOrder();
  await createShipmentForOrder(order.id as string);
  const res = await api(server.url, "POST", `/admin/orders/${order.id}/cancel`, { headers: admin, body: { reason: "Customer asked" } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(w.db.rows("orders").find((o) => o.id === order.id)?.status, "cancelled");
  assert.ok(w.shiprocket.calls.some((c) => /cancel/.test(c.path)), "Shiprocket asked to cancel");
  assert.deepEqual(dl.requests(), []);
});

/* ── Existing Delhivery shipments stay with Delhivery ───────────────────── */

test("Delhivery shipment: tracking asks Delhivery, never Shiprocket", async () => {
  const { order } = delhiveryShipment("DLV0000101");
  const res = await api(server.url, "GET", `/admin/orders/${order.id}/shipment/track`, { headers: admin });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.provider, "delhivery");
  assert.deepEqual(dl.requests().map((r) => r.path), ["/api/v1/packages/json/"]);
  assert.equal(w.shiprocket.calls.length, 0);
});

test("Delhivery shipment: the Delhivery webhook updates it; a Shiprocket webhook for the same AWB can't", async () => {
  const { order } = delhiveryShipment("DLV0000102", { status: "In Transit" }, { fulfillment_status: "Shipped" });
  const sr = await api(server.url, "POST", "/webhooks/courier/ship-events", {
    headers: { "x-api-key": "sr-hook-token" },
    body: { awb: "DLV0000102", current_status: "RTO INITIATED", current_status_id: 9, shipment_status: "RTO INITIATED", shipment_status_id: 9, current_timestamp: "2026-12-05 10:00:00" },
  });
  assert.ok(sr.status < 500);
  assert.equal(w.db.rows("orders").find((o) => o.id === order.id)?.fulfillment_status, "Shipped", "untouched by Shiprocket");

  const res = await api(server.url, "POST", "/webhooks/delhivery/dl-hook-token", {
    body: { AWB: "DLV0000102", Status: "Delivered", StatusType: "DL", StatusDateTime: "2026-12-05T10:00:00.000Z" },
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.applied, true);
  assert.equal(w.db.rows("orders").find((o) => o.id === order.id)?.fulfillment_status, "Delivered");
  assert.equal(w.shiprocket.calls.length, 0);
});

test("Delhivery shipment: admin cancel goes to Delhivery, never Shiprocket", async () => {
  const { order } = delhiveryShipment("DLV0000103", {}, { status: "cod_pending" });
  const res = await api(server.url, "POST", `/admin/orders/${order.id}/cancel`, { headers: admin, body: { reason: "Customer asked" } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(w.db.rows("orders").find((o) => o.id === order.id)?.status, "cancelled");
  assert.deepEqual(dl.requests().map((r) => r.path), ["/api/p/edit"], "Delhivery asked to cancel its waybill");
  assert.equal(w.shiprocket.calls.length, 0);
});

test("Delhivery shipment: label from Delhivery; Shiprocket courier choice / AWB refused with a reason and no call", async () => {
  const { order } = delhiveryShipment("DLV0000104");
  const label = await api(server.url, "POST", `/admin/orders/${order.id}/shipment/label`, { headers: admin });
  assert.equal(label.status, 200, JSON.stringify(label.body));
  assert.deepEqual(dl.requests().map((r) => r.path), ["/api/p/packing_slip/"]);

  const quotes = await api(server.url, "GET", `/admin/orders/${order.id}/shipment/couriers`, { headers: admin });
  assert.equal(quotes.status, 422);
  assert.match(quotes.body.error ?? quotes.body.message, /Delhivery/);
  const awb = await api(server.url, "POST", `/admin/orders/${order.id}/shipment/awb`, { headers: admin, body: { courierId: "51" } });
  assert.equal(awb.status, 422);
  assert.equal(w.shiprocket.calls.length, 0);
});

test("Delhivery shipment: already shipped → never re-booked; a failed Delhivery attempt is retried with Delhivery", async () => {
  const shipped = delhiveryShipment("DLV0000105");
  const r = await createShipmentForOrder(shipped.order.id as string);
  assert.equal(r.ok, true);
  assert.equal(r.alreadyShipped, true);

  const failed = delhiveryShipment(null);
  const retry = await api(server.url, "POST", `/admin/orders/${failed.order.id}/shipment`, { headers: admin });
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.equal(shipment(failed.order.id as string)!.provider, "delhivery", "courier never switches by itself");
  assert.match(String(shipment(failed.order.id as string)!.waybill), /^DLV/);
  assert.deepEqual(dl.requests().map((q) => q.path), ["/api/cmu/create.json"]);
  assert.equal(w.shiprocket.calls.length, 0);
});

test("Delhivery shipments are never polled; recovery to Delhivery is refused while Shiprocket is the default", async () => {
  delhiveryShipment("DLV0000106", { status: "In Transit", stage: "booked" });
  const p = await pollActiveShipments();
  assert.equal(p.polled, 0);
  const order = w.seedOrder();
  w.db.seed("shipments", [{ order_id: order.id, ref_no: order.id, provider: "shiprocket", waybill: null, status: "failed" }]);
  const move = await api(server.url, "POST", `/admin/orders/${order.id}/shipment/recover-to-delhivery`, { headers: admin, body: { reason: "test" } });
  assert.equal(move.status, 409);
  assert.equal(shipment(order.id as string)!.provider, "shiprocket");
  assert.deepEqual(dl.requests(), []);
  assert.equal(w.shiprocket.calls.length, 0);
});

/* ── Customer view, both couriers ───────────────────────────────────────── */

test("customer: a Shiprocket shipment shows courier, AWB, tracking link and events — nothing internal", async () => {
  const order = w.seedOrder();
  const none = await api(server.url, "GET", `/orders/${order.id}`, { token: w.token() });
  assert.equal(none.status, 200);
  assert.equal(none.body.data.shipment, null, "no AWB yet → nothing to track");

  await createShipmentForOrder(order.id as string);
  await api(server.url, "POST", `/admin/orders/${order.id}/shipment/awb`, { headers: admin, body: { courierId: "51" } });
  const s = shipment(order.id as string)!;
  w.db.seed("shipment_events", [
    { shipment_id: s.id, waybill: s.waybill, status: "PICKED UP", location: "Ahmedabad", occurred_at: "2026-12-05T06:00:00.000Z", provider: "shiprocket" },
  ]);
  const detail = await api(server.url, "GET", `/orders/${order.id}`, { token: w.token() });
  const v = detail.body.data.shipment;
  assert.equal(v.awb, s.waybill);
  assert.ok(v.trackingUrl);
  assert.deepEqual(v.events.map((e: { status: string }) => e.status), ["PICKED UP"]);
  assert.deepEqual(Object.keys(v).sort(), ["awb", "courier", "events", "status", "trackingUrl", "updatedAt"]);

  const list = await api(server.url, "GET", `/orders?phone=${encodeURIComponent(CUSTOMER)}`, { token: w.token() });
  const row = (list.body.data as any[]).find((o) => o.id === order.id);
  assert.equal(row.shipment.awb, s.waybill);
  const text = JSON.stringify(list.body) + JSON.stringify(detail.body);
  for (const secret of [String(s.provider_order_id), String(s.provider_shipment_id), "label_url", "last_error"]) {
    assert.equal(text.includes(`"${secret}"`), false, `customer response must not include ${secret}`);
  }
});

test("customer: a Delhivery shipment shows Delhivery with its public tracking link — no courier call", async () => {
  const { order } = delhiveryShipment("DLV0000107");
  const detail = await api(server.url, "GET", `/orders/${order.id}`, { token: w.token() });
  assert.equal(detail.body.data.shipment.awb, "DLV0000107");
  assert.match(String(detail.body.data.shipment.courier), /Delhivery/);
  assert.equal(detail.body.data.shipment.trackingUrl, "https://www.delhivery.com/track/package/DLV0000107");
  assert.equal(w.shiprocket.calls.length, 0);
  assert.deepEqual(dl.requests(), []);
  assert.deepEqual(requestsTo(SHIPROCKET_HOST), []);
});
