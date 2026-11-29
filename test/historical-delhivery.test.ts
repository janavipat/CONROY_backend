import "./helpers/env.js";
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { newWorld, startServer, api, type World } from "./helpers/world.js";
import { blocked, outbound } from "./helpers/net.js";
import { createShipmentForOrder } from "../src/services/shipping/createShipment.js";
import { pollActiveShipments } from "../src/services/shipping/poll.js";

/**
 * Orders shipped with Delhivery before the switch: their records stay intact
 * and readable, but nothing ever calls the retired Delhivery API.
 */

let server: Awaited<ReturnType<typeof startServer>>;
let w: World;
before(async () => (server = await startServer()));
after(async () => server.close());
beforeEach(() => (w = newWorld()));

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

test("a historical Delhivery order stays fully readable in admin (list + detail + history)", async () => {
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
  assert.equal(outbound.length, 0, "no network for history");
});

test("tracking a historical shipment returns its record and a 'retired' note — no Delhivery call", async () => {
  const { order } = historical();
  const res = await api(server.url, "GET", `/admin/orders/${order.id}/shipment/track`, { headers: admin });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.provider, "delhivery");
  assert.match(res.body.data.error, /retired/);
  assert.equal(blocked.length + outbound.length, 0);
});

test("the old Delhivery webhook endpoint is gone", async () => {
  const res = await api(server.url, "POST", "/webhooks/delhivery/dl-hook-token", { body: { AWB: "DLV0000123", Status: "Delivered" } });
  assert.equal(res.status, 404);
});

test("historical Delhivery shipments are never polled", async () => {
  historical({ status: "In Transit", stage: "booked" }, { fulfillment_status: "Shipped" });
  const r = await pollActiveShipments();
  assert.equal(r.polled, 0);
  assert.equal(w.shiprocket.calls.length, 0);
});

test("an order already shipped with Delhivery is reported as shipped — never re-booked with Shiprocket", async () => {
  const { order } = historical({}, { fulfillment_status: "Manifested" });
  const r = await createShipmentForOrder(order.id as string);
  assert.equal(r.ok, true);
  assert.equal(r.alreadyShipped, true);
  assert.equal(r.provider, "delhivery");
  assert.equal(w.shiprocket.calls.length, 0);
});

test("a Delhivery-era failed attempt (no AWB) is booked with Shiprocket only after an operator confirms", async () => {
  const order = w.seedOrder();
  w.db.seed("shipments", [{ order_id: order.id, ref_no: order.id, provider: "delhivery", waybill: null, status: "failed" }]);

  const auto = await createShipmentForOrder(order.id as string);
  assert.equal(auto.ok, false);
  assert.equal(auto.classification, "permanent");
  assert.match(auto.message, /Delhivery booking attempt from before the switch/);
  assert.equal(w.shiprocket.calls.length, 0);

  const confirmed = await api(server.url, "POST", `/admin/orders/${order.id}/shipment`, { headers: admin, body: { confirmNoDelhiveryBooking: true } });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  const [row] = w.db.rows("shipments");
  assert.equal(row.provider, "shiprocket");
  assert.match(String(row.waybill), /^MOCK/);
});

test("cancelling an order whose Delhivery shipment is still live is stopped with a clear instruction", async () => {
  const { order } = historical({ status: "Manifested" }, { fulfillment_status: "Manifested", status: "cod_pending" });
  const res = await api(server.url, "PATCH", `/orders/${order.id}/cancel`, { token: w.token(), body: { reason: "Changed my mind" } });
  assert.equal(res.status, 409);
  assert.match(res.body.message ?? res.body.error ?? JSON.stringify(res.body), /Delhivery panel/);
  assert.equal(w.db.rows("orders")[0].fulfillment_status, "Manifested", "nothing changed");
  assert.equal(blocked.length + outbound.length, 0);
});
