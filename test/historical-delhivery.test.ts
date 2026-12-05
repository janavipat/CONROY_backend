import "./helpers/env.js";
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { newWorld, startServer, api, type World } from "./helpers/world.js";
import { blocked, outbound } from "./helpers/net.js";
import { DelhiveryStub, SHIPROCKET_HOST, requestsTo } from "./helpers/delhiveryStub.js";
import { createShipmentForOrder } from "../src/services/shipping/createShipment.js";
import { pollActiveShipments } from "../src/services/shipping/poll.js";
import { env } from "../src/config/env.js";

/**
 * Existing Delhivery shipments while Shiprocket is the default courier
 * (SHIPPING_PROVIDER_DEFAULT=shiprocket, set explicitly by the test env):
 * each stays with Delhivery — the courier recorded on its row — for
 * tracking, cancellation, webhooks and retries. Only NEW shipments go to
 * Shiprocket. Delhivery is a stubbed host (helpers/delhiveryStub.ts).
 */

let server: Awaited<ReturnType<typeof startServer>>;
let w: World;
let dl: DelhiveryStub;
before(async () => (server = await startServer()));
after(async () => server.close());
beforeEach(() => {
  w = newWorld();
  dl = new DelhiveryStub().install();
});

const admin = { "x-admin-key": "test-admin-key" };

function historical(extra: Record<string, unknown> = {}, orderExtra: Record<string, unknown> = {}) {
  const order = w.seedOrder({ fulfillment_status: "Delivered", ...orderExtra });
  const [shipment] = w.db.seed("shipments", [
    { order_id: order.id, ref_no: order.id, provider: "delhivery", waybill: "DLV0000123", status: "Delivered", label_url: "https://delhivery.example/label.pdf", declared_g: 650, create_response: { success: true }, ...extra },
  ]);
  w.db.seed("shipment_events", [
    { shipment_id: shipment.id, waybill: "DLV0000123", status: "Manifested", occurred_at: "2026-09-01T10:00:00.000Z", provider: "delhivery", payload: {} },
    { shipment_id: shipment.id, waybill: "DLV0000123", status: "Delivered", occurred_at: "2026-09-04T10:00:00.000Z", provider: "delhivery", payload: {} },
  ]);
  return { order, shipment };
}

test("Shiprocket is the default in this file (set explicitly)", () => {
  assert.equal(env.SHIPPING_PROVIDER_DEFAULT, "shiprocket");
});

test("a Delhivery order stays fully readable in admin (list + detail + history)", async () => {
  const { order } = historical();
  const detail = await api(server.url, "GET", `/admin/orders/${order.id}`, { headers: admin });
  assert.equal(detail.status, 200);
  const s = detail.body.data.shipment;
  assert.equal(s.provider, "delhivery");
  assert.equal(s.providerLabel, "Delhivery");
  assert.equal(s.awb, "DLV0000123");
  assert.equal(s.labelUrl, "https://delhivery.example/label.pdf");
  assert.equal(s.trackingUrl, "https://www.delhivery.com/track/package/DLV0000123", "a plain public link, no API");
  assert.equal(s.packageWeightG, 650);
  assert.deepEqual(detail.body.data.shipmentEvents.map((e: any) => e.status), ["Manifested", "Delivered"]);

  const list = await api(server.url, "GET", "/admin/orders", { headers: admin });
  assert.equal(list.body.data[0].waybill, "DLV0000123");
  assert.equal(list.body.data[0].shipment.provider, "delhivery");
  assert.equal(list.body.data[0].defaultProvider, "shiprocket", "new shipments: Shiprocket");
  assert.equal(detail.body.data.defaultProviderLabel, "Shiprocket");
  assert.equal(outbound.length, 0, "no network for history");
});

test("tracking a Delhivery shipment asks Delhivery (production's call) — never Shiprocket", async () => {
  const { order } = historical();
  const res = await api(server.url, "GET", `/admin/orders/${order.id}/shipment/track`, { headers: admin });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.provider, "delhivery");
  assert.equal(res.body.data.courierStatus, "In Transit");
  assert.deepEqual(
    dl.requests().map((r) => `${r.method} ${r.path}?${r.query.map((q) => q.join("=")).join("&")}`),
    ["GET /api/v1/packages/json/?waybill=DLV0000123"],
  );
  assert.equal(w.shiprocket.calls.length, 0);
  assert.deepEqual(blocked, []);
});

test("the Delhivery webhook is live alongside Shiprocket's: token-protected, applied to the Delhivery row", async () => {
  const { order } = historical({ status: "In Transit" }, { fulfillment_status: "Shipped" });
  const wrong = await api(server.url, "POST", "/webhooks/delhivery/not-the-token", { body: { AWB: "DLV0000123", Status: "Delivered" } });
  assert.equal(wrong.status, 404);
  const res = await api(server.url, "POST", "/webhooks/delhivery/dl-hook-token", {
    body: { AWB: "DLV0000123", Status: "Delivered", StatusType: "DL", StatusDateTime: "2026-09-05T10:00:00.000Z" },
  });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ok: true, applied: true, deduped: false, unmatched: false });
  assert.equal(w.db.rows("orders").find((o) => o.id === order.id)?.fulfillment_status, "Delivered");
  assert.equal(w.db.rows("shipment_events").at(-1)?.provider, "delhivery");
  assert.equal(outbound.length, 0, "a webhook calls no courier");
});

test("Delhivery shipments are never polled (production never polled them)", async () => {
  historical({ status: "In Transit", stage: "booked" }, { fulfillment_status: "Shipped" });
  const r = await pollActiveShipments();
  assert.equal(r.polled, 0);
  assert.equal(w.shiprocket.calls.length, 0);
  assert.deepEqual(dl.requests(), []);
});

test("an order already shipped with Delhivery is reported as shipped — never re-booked", async () => {
  const { order } = historical({}, { fulfillment_status: "Manifested" });
  const r = await createShipmentForOrder(order.id as string);
  assert.equal(r.ok, true);
  assert.equal(r.alreadyShipped, true);
  assert.equal(r.provider, "delhivery");
  assert.equal(r.message, "Already shipped — waybill DLV0000123.");
  assert.equal(w.shiprocket.calls.length, 0);
  assert.deepEqual(dl.requests(), []);
});

test("a Delhivery attempt without an AWB is retried with Delhivery (its row's courier), not Shiprocket", async () => {
  const order = w.seedOrder();
  w.db.seed("shipments", [{ order_id: order.id, ref_no: order.id, provider: "delhivery", waybill: null, status: "failed" }]);
  const auto = await createShipmentForOrder(order.id as string);
  assert.equal(auto.ok, true, auto.message);
  assert.equal(auto.provider, "delhivery");
  assert.deepEqual(dl.requests().map((r) => r.path), ["/api/cmu/create.json"]);
  assert.equal(w.shiprocket.calls.length, 0);
  assert.equal(w.db.rows("shipments")[0].provider, "delhivery");
});

test("an operator can move a Delhivery attempt without an AWB to Shiprocket (Shiprocket default + explicit confirmation)", async () => {
  const order = w.seedOrder();
  w.db.seed("shipments", [{ order_id: order.id, ref_no: order.id, provider: "delhivery", waybill: null, status: "failed" }]);
  const confirmed = await api(server.url, "POST", `/admin/orders/${order.id}/shipment`, { headers: admin, body: { confirmNoDelhiveryBooking: true } });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  const [row] = w.db.rows("shipments");
  assert.equal(row.provider, "shiprocket");
  assert.match(String(row.waybill), /^MOCK/);
  assert.deepEqual(dl.requests(), [], "Delhivery not asked");
});

test("a NEW shipment goes to Shiprocket (mock) when SHIPPING_PROVIDER_DEFAULT=shiprocket — Delhivery never contacted", async () => {
  const order = w.seedOrder();
  const r = await createShipmentForOrder(order.id as string);
  assert.equal(r.ok, true, r.message);
  assert.equal(r.provider, "shiprocket");
  assert.equal(w.db.rows("shipments")[0].provider, "shiprocket");
  assert.ok(w.shiprocket.calls.length > 0);
  assert.deepEqual(dl.requests(), []);
  assert.deepEqual(requestsTo(SHIPROCKET_HOST), [], "mock mode: in-process, no network");
});

test("cancelling an order with a live Delhivery shipment cancels it at Delhivery (production's call)", async () => {
  historical({ status: "Manifested" }, { fulfillment_status: "Manifested", status: "cod_pending" });
  const order = w.db.rows("orders")[0];
  const res = await api(server.url, "PATCH", `/orders/${order.id}/cancel`, { token: w.token(), body: { reason: "Changed my mind" } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(w.db.rows("orders")[0].status, "cancelled");
  assert.equal(w.db.rows("shipments")[0].status, "Cancelled");
  assert.deepEqual(dl.requests().map((r) => `${r.method} ${r.path}`), ["POST /api/p/edit"]);
  assert.equal(w.shiprocket.calls.length, 0);
});

test("Delhivery refusing because the parcel is in transit: 409, nothing changed", async () => {
  const { order } = historical({ status: "Manifested" }, { fulfillment_status: "Manifested", status: "cod_pending" });
  dl.edit = () => new Response(JSON.stringify({ status: "Failure", error: "Shipment is in transit" }), { status: 200 });
  const res = await api(server.url, "PATCH", `/orders/${order.id}/cancel`, { token: w.token(), body: { reason: "Changed my mind" } });
  assert.equal(res.status, 409);
  assert.equal(w.db.rows("orders")[0].fulfillment_status, "Manifested", "nothing changed");
});
