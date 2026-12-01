import "./helpers/env-temp-packaging.js";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { newWorld, type World } from "./helpers/world.js";
import { blocked } from "./helpers/net.js";
import { buildPackage, parsePackagingConfig } from "../src/lib/shipping/package.js";
import { createShipmentForOrder } from "../src/services/shipping/createShipment.js";

/**
 * The TEMPORARY TEST packaging (helpers/env-temp-packaging.ts): one box,
 * 35 × 25 × 8 cm, 100 g empty, holds 2 trousers; trousers at 500 g each.
 * Bookings go to the in-process Shiprocket mock only.
 */

let w: World;
beforeEach(() => {
  w = newWorld();
  for (const p of w.db.table("products")) p.weight_g = 500;
});

const trouser = (quantity: number) => [
  { product_handle: "linen-ivory", title: "Men's Ivory Linen", size: "32", fit: "Straight fit", price: 1999, quantity },
];

test("the configuration parses as one valid box", () => {
  const cfg = parsePackagingConfig();
  assert.deepEqual(cfg.errors, []);
  assert.deepEqual(cfg.boxes, [{ code: "TEMP-TEST-2", maxUnits: 2, lengthCm: 35, breadthCm: 25, heightCm: 8, boxWeightG: 100 }]);
});

test("package selection: 1 trouser → 600 g, 2 trousers → 1,100 g, both in TEMP-TEST-2 (35 × 25 × 8 cm)", () => {
  const one = buildPackage([{ title: "Trouser", quantity: 1, weightG: 500 }]);
  const two = buildPackage([{ title: "Trouser", quantity: 2, weightG: 500 }]);
  const mixed = buildPackage([
    { title: "Linen", quantity: 1, weightG: 500 },
    { title: "Twill", quantity: 1, weightG: 500 },
  ]);
  assert.ok(one.ok && two.ok && mixed.ok);
  assert.deepEqual([one.pkg.weightG, one.pkg.boxCode, one.pkg.dimensionsCm], [600, "TEMP-TEST-2", { length: 35, breadth: 25, height: 8 }]);
  assert.deepEqual([two.pkg.weightG, two.pkg.boxCode, two.pkg.dimensionsCm], [1100, "TEMP-TEST-2", { length: 35, breadth: 25, height: 8 }]);
  assert.equal(mixed.pkg.weightG, 1100, "two different trousers share the box");
});

test("3+ trousers: blocked with a clear message (one parcel per order; no split shipments)", () => {
  const three = buildPackage([{ title: "Trouser", quantity: 3, weightG: 500 }]);
  assert.equal(three.ok, false);
  assert.match(three.ok ? "" : three.errors[0], /No configured box holds 3 units \(largest holds 2\).*one parcel per order.*split shipments aren't supported/);
});

test("booking (mock): one and two trousers send the right parcel to Shiprocket", async () => {
  for (const [qty, kg, svcKg] of [[1, 0.6, "0.600"], [2, 1.1, "1.100"]] as const) {
    const order = w.seedOrder({ subtotal: 1999 * qty, discount: 0 }, trouser(qty));
    const out = await createShipmentForOrder(order.id as string);
    assert.equal(out.ok, true, out.message);
    const payload = w.srCreates().at(-1)!;
    assert.deepEqual([payload.length, payload.breadth, payload.height, payload.weight], [35, 25, 8, kg]);
    const svc = w.shiprocket.calls.filter((c) => c.path === "/v1/external/courier/serviceability/").at(-1)!;
    assert.equal(svc.query!.weight, svcKg);
    const row = w.db.rows("shipments").find((s) => s.order_id === order.id)!;
    assert.deepEqual([row.declared_g, row.package_box, row.package_length_cm, row.package_breadth_cm, row.package_height_cm], [qty * 500 + 100, "TEMP-TEST-2", 35, 25, 8]);
  }
  assert.equal(blocked.length, 0, "no real network");
});

test("booking (mock): three trousers are refused before any Shiprocket call, with the reason recorded", async () => {
  const order = w.seedOrder({ subtotal: 1999 * 3, discount: 0 }, trouser(3));
  const out = await createShipmentForOrder(order.id as string);
  assert.equal(out.ok, false);
  assert.equal(out.classification, "permanent");
  assert.match(out.message, /No configured box holds 3 units.*pack and book this order manually/);
  assert.equal(w.shiprocket.calls.length, 0);
  assert.match(String(w.db.rows("shipments")[0].last_error), /one parcel per order/);
});
