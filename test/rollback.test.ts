import "./helpers/env.js";
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { newWorld, startServer, api, type World } from "./helpers/world.js";
import { env } from "../src/config/env.js";
import { createShipmentForOrder } from "../src/services/shipping/createShipment.js";

/**
 * Rollback: switching SHIPPING_PROVIDER_DEFAULT back (or forward) only
 * affects NEW shipments. Every existing shipment keeps its own courier for
 * tracking, cancellation and webhooks.
 */

let server: Awaited<ReturnType<typeof startServer>>;
let w: World;
before(async () => (server = await startServer()));
after(async () => {
  env.SHIPPING_PROVIDER_DEFAULT = "delhivery";
  await server.close();
});
beforeEach(() => (w = newWorld()));

test("switching the default back to Delhivery leaves Shiprocket shipments with Shiprocket", async () => {
  env.SHIPPING_PROVIDER_DEFAULT = "shiprocket";
  const a = w.seedOrder();
  const booked = await createShipmentForOrder(a.id as string);
  assert.equal(booked.provider, "shiprocket");

  // Roll back.
  env.SHIPPING_PROVIDER_DEFAULT = "delhivery";
  const b = w.seedOrder();
  const second = await createShipmentForOrder(b.id as string);
  assert.equal(second.provider, "delhivery");
  assert.equal(w.delhivery.creates.length, 1);

  // A's admin tracking and cancellation still go to Shiprocket.
  const track = await api(server.url, "GET", `/admin/orders/${a.id}/shipment/track`, { headers: { "x-admin-key": "test-admin-key" } });
  assert.equal(track.body.data.provider, "shiprocket");

  const cancel = await api(server.url, "PATCH", `/orders/${a.id}/cancel`, { token: w.token(), body: { reason: "Changed my mind" } });
  assert.equal(cancel.status, 200);
  assert.equal(w.shiprocket.calls.filter((c) => c.path === "/v1/external/orders/cancel").length, 1);
  assert.equal(w.delhivery.cancels.length, 0);

  // B cancels through Delhivery.
  const cancelB = await api(server.url, "PATCH", `/orders/${b.id}/cancel`, { token: w.token(), body: { reason: "Changed my mind" } });
  assert.equal(cancelB.status, 200);
  assert.equal(w.delhivery.cancels.length, 1);
});

test("with Shiprocket as default, existing Delhivery shipments still track, cancel and take webhooks via Delhivery", async () => {
  env.SHIPPING_PROVIDER_DEFAULT = "shiprocket";
  const order = w.seedOrder({ fulfillment_status: "Manifested" });
  w.db.seed("shipments", [{ order_id: order.id, ref_no: order.id, provider: "delhivery", waybill: "DLVOLD1", status: "Manifested", create_response: { success: true } }]);

  const hook = await api(server.url, "POST", "/webhooks/delhivery/dl-hook-token", {
    body: { AWB: "DLVOLD1", Status: "In Transit", StatusType: "IT", StatusDateTime: "2026-10-24T10:00:00Z" },
  });
  assert.equal(hook.status, 200);
  assert.equal(w.db.rows("orders")[0].fulfillment_status, "Shipped");

  // Re-running the job for it never re-books with the new default.
  const again = await createShipmentForOrder(order.id as string);
  assert.equal(again.alreadyShipped, true);
  assert.equal(w.shiprocket.calls.length, 0);
});

test("a failed Delhivery attempt stays with Delhivery unless an admin explicitly moves it", async () => {
  const order = w.seedOrder();
  w.db.seed("shipments", [{ order_id: order.id, ref_no: order.id, provider: "delhivery", waybill: null, status: "failed" }]);
  env.SHIPPING_PROVIDER_DEFAULT = "shiprocket";

  const retry = await createShipmentForOrder(order.id as string);
  assert.equal(retry.provider, "delhivery", "the row's courier wins over the new default");

  const order2 = w.seedOrder();
  w.db.seed("shipments", [{ order_id: order2.id, ref_no: order2.id, provider: "delhivery", waybill: null, status: "failed" }]);
  const moved = await createShipmentForOrder(order2.id as string, { provider: "shiprocket" });
  assert.equal(moved.provider, "shiprocket", "explicit admin choice for a never-booked row");
});
