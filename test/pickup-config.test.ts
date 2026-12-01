import "./helpers/env-pickup.js";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { newWorld, type World } from "./helpers/world.js";
import { blocked } from "./helpers/net.js";
import { env } from "../src/config/env.js";
import { buildShiprocketOrder } from "../src/lib/shipping/providers/shiprocket/payload.js";
import { checkServiceability } from "../src/lib/shipping/providers/shiprocket/courier.js";
import type { CreateShipmentInput } from "../src/lib/shipping/provider.js";

/**
 * The pickup address reaches Shiprocket through exactly two settings: the
 * registered nickname (order payload `pickup_location`) and its PIN code
 * (serviceability `pickup_postcode`). No booking happens in this file.
 */

let w: World;
beforeEach(() => (w = newWorld()));

const order: CreateShipmentInput = {
  orderId: "PICKUP-CHECK-1",
  shipTo: { name: "Asha Patel", phone: "9876543210", line1: "12 Test Street", city: "Ahmedabad", state: "Gujarat", pincode: "380009", country: "India" },
  email: "asha.patel@example.test",
  paymentMode: "prepaid",
  items: [{ title: "Men's Ivory Linen", quantity: 1, sku: "linen-ivory-32", unitPrice: 1999 }],
  itemsTotal: 1999,
  discount: 0,
  shippingCharges: 0,
  payable: 1999,
  weightG: 600,
  dimensionsCm: { length: 35, breadth: 25, height: 8 },
};

test("the pickup configuration is loaded", () => {
  assert.equal(env.SHIPROCKET_PICKUP_LOCATION, "warehouse");
  assert.equal(env.SHIPROCKET_PICKUP_PINCODE, "360005");
});

test("order payload carries the registered nickname as pickup_location", () => {
  const r = buildShiprocketOrder(order);
  assert.ok(r.ok, r.ok ? "" : r.errors.join(" | "));
  assert.equal(r.payload.pickup_location, "warehouse");
});

test("serviceability asks from the pickup PIN code (read-only, mock)", async () => {
  const svc = await checkServiceability({ deliveryPincode: "380009", cod: false, weightG: 600, dimensionsCm: order.dimensionsCm });
  assert.equal(svc.ok, true);
  const q = w.shiprocket.calls.find((c) => c.path === "/v1/external/courier/serviceability/")!.query!;
  assert.equal(q.pickup_postcode, "360005");
  assert.equal(q.delivery_postcode, "380009");
  assert.equal(w.shiprocket.orders.size, 0, "nothing booked");
  assert.equal(blocked.length, 0, "no real network");
});

test("without a pickup location or PIN code, nothing is sent", async () => {
  const saved = { loc: env.SHIPROCKET_PICKUP_LOCATION, pin: env.SHIPROCKET_PICKUP_PINCODE };
  const mutable = env as { SHIPROCKET_PICKUP_LOCATION: string; SHIPROCKET_PICKUP_PINCODE: string };
  try {
    mutable.SHIPROCKET_PICKUP_LOCATION = "";
    mutable.SHIPROCKET_PICKUP_PINCODE = "";
    const r = buildShiprocketOrder(order);
    assert.equal(r.ok, false);
    assert.match(r.ok ? "" : r.errors.join(), /No pickup location is configured/);
    const svc = await checkServiceability({ deliveryPincode: "380009", cod: false, weightG: 600 });
    assert.match(svc.error?.message ?? "", /No pickup PIN code is configured/);
    assert.equal(w.shiprocket.calls.length, 0);
  } finally {
    mutable.SHIPROCKET_PICKUP_LOCATION = saved.loc;
    mutable.SHIPROCKET_PICKUP_PINCODE = saved.pin;
  }
});
