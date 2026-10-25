import "./helpers/env.js";
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { newWorld, startServer, api, SHIP_ADDRESS, CUSTOMER, type World } from "./helpers/world.js";
import { blocked } from "./helpers/net.js";
import { createShipmentForOrder, SHIPMENT_V2_COLUMNS } from "../src/services/shipping/createShipment.js";

/**
 * Existing Delhivery behaviour must be unchanged: same create payload, same
 * webhook path and token, same cancellation rules, and it keeps working
 * against a database where shipping-v2.sql has NOT been applied yet.
 */

let server: Awaited<ReturnType<typeof startServer>>;
let w: World;
before(async () => (server = await startServer()));
after(async () => server.close());
beforeEach(() => (w = newWorld()));

const LEGACY_DELHIVERY_FIELDS = [
  "add", "address_type", "city", "cod_amount", "country", "name", "order", "payment_mode", "phone", "pin",
  "products_desc", "quantity", "shipping_mode", "state", "total_amount", "weight",
].sort();

async function placeCodOrder(token = w.token()) {
  return api(server.url, "POST", "/orders", {
    token,
    body: { paymentMethod: "cod", items: [{ productHandle: "linen-ivory", size: "32", quantity: 2 }], shipAddress: SHIP_ADDRESS, fullName: "Asha" },
  });
}

test("COD checkout books with Delhivery using the unchanged payload", async () => {
  const res = await placeCodOrder();
  assert.equal(res.status, 201);
  assert.equal(w.delhivery.creates.length, 1);

  const shipment = (w.delhivery.creates[0] as { shipments: Record<string, unknown>[]; pickup_location: { name: string } }).shipments[0];
  assert.deepEqual(Object.keys(shipment).sort(), LEGACY_DELHIVERY_FIELDS, "no new fields (e.g. dimensions) sent to Delhivery");
  assert.equal(shipment.payment_mode, "COD");
  // COD amount = subtotal − discount (a standing campaign discounts 2+ units).
  const [o] = w.db.rows("orders");
  assert.equal(shipment.cod_amount, String((o.subtotal as number) - (o.discount as number)));
  assert.equal(shipment.total_amount, shipment.cod_amount);
  assert.equal(shipment.weight, "900"); // 450 g × 2
  assert.equal(shipment.pin, SHIP_ADDRESS.pincode);

  const [row] = w.db.rows("shipments");
  assert.equal(row.provider, "delhivery");
  assert.match(String(row.waybill), /^DLV/);
  assert.equal(row.courier_name, "Delhivery");
  assert.equal(row.stage, "booked");
  const [order] = w.db.rows("orders");
  assert.equal(order.fulfillment_status, "Manifested");
  assert.equal(blocked.length, 0);
});

test("still works when shipping-v2.sql has not been applied (deploy-before-migrate)", async () => {
  w.db.missingColumns.set("shipments", new Set(SHIPMENT_V2_COLUMNS));
  w.db.missingColumns.set("shipment_events", new Set(["provider", "status_code"]));
  w.db.missingColumns.set("order_items", new Set(["sku", "hsn"]));

  const res = await placeCodOrder();
  assert.equal(res.status, 201);
  assert.equal(w.delhivery.creates.length, 1);
  const [row] = w.db.rows("shipments");
  assert.match(String(row.waybill), /^DLV/);
  assert.equal(row.stage, undefined, "optional columns were dropped, not required");
  assert.equal(w.db.rows("orders")[0].fulfillment_status, "Manifested");
});

test("a pre-existing Delhivery shipment keeps receiving webhook updates (path token, dedup, monotonic)", async () => {
  const order = w.seedOrder({ fulfillment_status: "Manifested" });
  w.db.seed("shipments", [{ order_id: order.id, ref_no: order.id, provider: "delhivery", waybill: "LEGACY123", status: "Manifested", create_response: { success: true } }]);

  const scan = { AWB: "LEGACY123", Status: "In Transit", StatusType: "IT", StatusDateTime: "2026-10-24T10:00:00Z" };
  const bad = await api(server.url, "POST", "/webhooks/delhivery/wrong-token", { body: scan });
  assert.equal(bad.status, 404);

  for (let i = 0; i < 3; i++) {
    const res = await api(server.url, "POST", "/webhooks/delhivery/dl-hook-token", { body: scan });
    assert.equal(res.status, 200);
  }
  assert.equal(w.db.rows("shipment_events").length, 1, "retries de-duplicated");
  assert.equal(w.db.rows("orders")[0].fulfillment_status, "Shipped");

  // Out-of-order: a lower-rank scan after Delivered must not move it back.
  await api(server.url, "POST", "/webhooks/delhivery/dl-hook-token", { body: { AWB: "LEGACY123", Status: "Delivered", StatusType: "DL", StatusDateTime: "2026-10-26T10:00:00Z" } });
  await api(server.url, "POST", "/webhooks/delhivery/dl-hook-token", { body: { AWB: "LEGACY123", Status: "In Transit", StatusType: "IT", StatusDateTime: "2026-10-25T10:00:00Z" } });
  assert.equal(w.db.rows("orders")[0].fulfillment_status, "Delivered");
});

test("customer cancellation of a booked Delhivery order cancels at Delhivery first", async () => {
  await placeCodOrder();
  const [order] = w.db.rows("orders");
  const res = await api(server.url, "PATCH", `/orders/${order.id}/cancel`, { token: w.token(), body: { reason: "Changed my mind" } });
  assert.equal(res.status, 200);
  assert.equal(w.delhivery.cancels.length, 1);
  assert.equal(w.db.rows("orders")[0].fulfillment_status, "Cancelled");
  assert.equal(w.db.rows("shipments")[0].status, "Cancelled");
});

test("Delhivery 'in transit' refusal blocks the cancellation and changes nothing", async () => {
  await placeCodOrder();
  w.delhivery.cancelReply = { status: 200, body: { status: "Failure", error: "Shipment already picked up and in transit" } };
  const [order] = w.db.rows("orders");
  const res = await api(server.url, "PATCH", `/orders/${order.id}/cancel`, { token: w.token(), body: { reason: "Changed my mind" } });
  assert.equal(res.status, 409);
  assert.equal(w.db.rows("orders")[0].fulfillment_status, "Manifested");
  assert.notEqual(w.db.rows("shipments")[0].status, "Cancelled");
});

test("retrying a Delhivery job for an already-shipped order is a no-op", async () => {
  await placeCodOrder();
  const [order] = w.db.rows("orders");
  const again = await createShipmentForOrder(order.id as string);
  assert.equal(again.ok, true);
  assert.equal(again.alreadyShipped, true);
  assert.equal(w.delhivery.creates.length, 1);
});

test("order phone comes from the session, not the request body", async () => {
  const res = await api(server.url, "POST", "/orders", {
    token: w.token(),
    body: { paymentMethod: "cod", phone: "+910000000000", items: [{ productHandle: "linen-ivory", size: "32", quantity: 1 }], shipAddress: SHIP_ADDRESS },
  });
  assert.equal(res.status, 201);
  assert.equal(w.db.rows("orders")[0].phone, CUSTOMER);
});

test("admin tracking of a Delhivery shipment goes to Delhivery with its waybill (unchanged)", async () => {
  const order = w.seedOrder({ fulfillment_status: "Manifested" });
  w.db.seed("shipments", [{ order_id: order.id, ref_no: order.id, provider: "delhivery", waybill: "DLVTRACK1", status: "Manifested" }]);
  const res = await api(server.url, "GET", `/admin/orders/${order.id}/shipment/track`, { headers: { "x-admin-key": "test-admin-key" } });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.provider, "delhivery");
  assert.deepEqual(w.delhivery.trackCalls, ["DLVTRACK1"]);
  assert.equal(res.body.data.courierStatus, "In Transit");
  assert.equal(res.body.data.trackingUrl, "https://www.delhivery.com/track/package/DLVTRACK1");
});

test("cron runs a queued Delhivery job exactly as before", async () => {
  const order = w.seedOrder();
  w.db.seed("shipment_jobs", [{ order_id: order.id, kind: "create" }]);
  const res = await api(server.url, "GET", "/jobs/shipment/run", { headers: { Authorization: "Bearer cron-test" } });
  assert.equal(res.status, 200);
  assert.equal(res.body.processed, 1);
  assert.equal(w.delhivery.creates.length, 1);
  assert.equal(w.db.rows("shipment_jobs")[0].state, "done");
});
