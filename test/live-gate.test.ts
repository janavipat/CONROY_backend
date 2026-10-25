import "./helpers/env-live.js";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { newWorld, type World } from "./helpers/world.js";
import { blocked, outbound } from "./helpers/net.js";
import { createShipmentForOrder } from "../src/services/shipping/createShipment.js";
import { shiprocketProvider } from "../src/lib/shipping/providers/shiprocket/index.js";

/**
 * Live Shiprocket booking stays disabled until explicitly enabled: with
 * SHIPROCKET_MODE=live but SHIPROCKET_LIVE_BOOKING_ENABLED=false, nothing that
 * creates or cancels a real shipment ever leaves the process.
 */

let w: World;
beforeEach(() => (w = newWorld()));

test("booking is refused permanently with no network call", async () => {
  const order = w.seedOrder();
  const out = await createShipmentForOrder(order.id as string);
  assert.equal(out.ok, false);
  assert.equal(out.classification, "permanent");
  assert.match(out.message, /Live Shiprocket booking is disabled/);
  assert.equal(outbound.filter((r) => r.url.host === "shiprocket-api.test").length, 0);
  assert.equal(blocked.length, 0);
});

test("cancellation is refused too (reported as unresolved, never assumed done)", async () => {
  const r = await shiprocketProvider.cancelBooking({ providerOrderId: "123", waybill: "SR1", booked: true });
  assert.equal(r.outcome, "failed");
  assert.equal(blocked.length, 0);
});
