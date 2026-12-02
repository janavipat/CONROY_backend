import "./helpers/env.js";
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { newWorld, startServer, CUSTOMER, type World } from "./helpers/world.js";
import { runLocalE2E } from "./helpers/e2eFlow.js";

/**
 * The complete local order, end to end (see helpers/e2eFlow.ts). Every step
 * runs through the real routes and services against the in-memory test DB,
 * the Razorpay stub and the Shiprocket mock — never the network.
 */

let server: Awaited<ReturnType<typeof startServer>>;
let w: World;
before(async () => (server = await startServer()));
after(async () => server.close());
beforeEach(() => (w = newWorld()));

test("checkout → payment → automatic Shiprocket booking → tracking → WhatsApp → admin", async () => {
  const r = await runLocalE2E(server.url, w);

  // Checkout and payment confirmation.
  assert.equal(r.checkout.status, 200);
  assert.equal(r.payment.status, 201);
  assert.equal(r.payment.orderStatus, "paid");

  // The booking, in the documented order, against the mock only.
  assert.deepEqual(
    r.shiprocketExchange.map((e) => e.request).slice(0, 6),
    [
      "GET /v1/external/courier/serviceability/",
      "POST /v1/external/orders/create/adhoc",
      "POST /v1/external/courier/assign/awb",
      "POST /v1/external/courier/generate/label",
      "POST /v1/external/courier/generate/pickup",
      "POST /v1/external/manifests/generate",
    ],
  );
  assert.ok(r.shiprocketExchange.slice(0, 6).every((e) => e.status === 200));
  assert.equal(r.payload.order_id, r.orderId);
  assert.equal(r.payload.payment_method, "Prepaid");
  assert.equal(r.payload.weight, 0.47, "450 g product + one 20 g plastic bag (test fixture)");

  // Tracking moved the order to Delivered.
  assert.ok(r.webhooks.every((h) => h.status === 200));
  assert.equal(r.finalOrder.fulfillment_status, "Delivered");

  // WhatsApp: simulated, one per moment, to this customer.
  assert.deepEqual(
    r.whatsapp.map((n) => n.event).sort(),
    ["order_confirmed", "order_delivered", "order_in_transit", "order_out_for_delivery", "order_picked_up", "order_shipped", "shipment_created"],
  );
  assert.ok(r.whatsapp.every((n) => n.status === "simulated" && n.to_phone === CUSTOMER));

  // Admin shows the full shipment.
  const s = r.adminOrder.shipment as Record<string, unknown>;
  assert.equal(s.provider, "shiprocket");
  assert.match(String(s.awb), /^MOCK/);
  assert.equal(s.lastTrackingStatus, "DELIVERED");
  assert.equal(s.pickupStatus, "picked_up");

  // Nothing left the process.
  assert.deepEqual(r.network.blocked, []);
  assert.deepEqual(r.network.outbound.filter((h) => h !== "api.razorpay.com"), [], "only the Razorpay stub was reached");
});
