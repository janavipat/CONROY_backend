import "./helpers/env-checkout-one-order.js";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { stubHost, json, outbound } from "./helpers/net.js";
import { newWorld, startServer, api, type World } from "./helpers/world.js";
import { __liveTransportForTests, __setShiprocketTransportForTests } from "../src/lib/shipping/providers/shiprocket/transport.js";
import { CREATE_ORDER_PATH } from "../scripts/shiprocket-readonly.js";
import { approvalFiles, approvalState, approvePending, decideCreateOrder, sha256, validatePayload } from "../scripts/shiprocket-order-approval.js";

/**
 * The whole local → Shiprocket path, as the website drives it: the storefront's
 * own COD checkout request (no session token) → order saved → automatic
 * booking attempt HELD by the approval gate → payload validated → approved →
 * the admin "Create shipment" retry sends exactly ONE order → nothing more,
 * and no shipment operation ever. Shiprocket is a stubbed host.
 */

const HOST = "shiprocket-api.test";
const files = approvalFiles(mkdtempSync(path.join(tmpdir(), "conroy-checkout-one-")));
process.on("exit", () => rmSync(files.dir, { recursive: true, force: true }));
let w: World;
let server: { url: string; close: () => Promise<void> };
let creates = 0;
let sentBody = "";
let orderId = "";
const srPaths = () => outbound.filter((r) => r.url.host === HOST).map((r) => `${r.method} ${r.url.pathname}`);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

before(async () => {
  w = newWorld();
  for (const p of w.db.table("products")) p.weight_g = 500;
  stubHost(HOST, (req) => {
    const p = req.url.pathname;
    if (p.endsWith("/auth/login")) return json({ token: "t" });
    if (p.endsWith("/courier/serviceability/")) {
      return json({ data: { available_courier_companies: [{ courier_company_id: 51, courier_name: "Blue Dart Air", rate: 90, cod: 1, blocked: 0 }], recommended_courier_company_id: 51 } });
    }
    if (p === "/v1/external/orders" && req.method === "GET") {
      return json({ data: creates ? [{ id: 9001, channel_order_id: orderId, status: "NEW", shipments: [{ id: 9101, awb: "", courier: "" }] }] : [] });
    }
    if (p === CREATE_ORDER_PATH) {
      const d = decideCreateOrder(req.body, files); // the sandbox's gate
      if (d.action !== "send") return json({ message: d.reason }, 409);
      creates++;
      sentBody = req.body;
      return json({ order_id: 9001, shipment_id: 9101, status: "NEW" });
    }
    return json({ message: `unexpected ${req.method} ${p}` }, 500);
  });
  __setShiprocketTransportForTests(__liveTransportForTests());
  server = await startServer();
});
after(async () => {
  __setShiprocketTransportForTests(null);
  await server.close();
});

test("1. the storefront's COD checkout request (signed-in customer) is accepted and saved", async () => {
  // Exactly what src/services/orders.ts createOrder() sends, with the session.
  const res = await api(server.url, "POST", "/orders", {
    token: w.token("+919876543210"),
    body: {
      email: "buyer@example.test",
      paymentMethod: "cod",
      phone: "+919876543210",
      fullName: "Test Buyer",
      shippingAddress: "12 Test Street, Ahmedabad, Gujarat 380009",
      shipAddress: { name: "Test Buyer", phone: "+919876543210", line1: "12 Test Street", city: "Ahmedabad", state: "Gujarat", pincode: "380009", country: "India" },
      items: [{ productHandle: "twill-navy", size: "32", quantity: 1 }],
    },
  });
  assert.equal(res.status < 300, true, JSON.stringify(res.body));
  assert.equal(res.body.ok, true);
  orderId = res.body.data.id;
  const order = w.db.rows("orders").find((o) => o.id === orderId)!;
  assert.equal(order.status, "cod_pending");
  assert.equal(order.email, "buyer@example.test");
});

test("2. the automatic booking attempt is HELD — nothing created", async () => {
  for (let i = 0; i < 100 && !approvalState(files).pending; i++) await wait(20);
  const { pending } = approvalState(files);
  assert.ok(pending, "a payload is waiting for approval");
  assert.equal(pending.orderId, orderId);
  assert.equal(creates, 0);
});

test("3. the held payload passes every required-field check", () => {
  const { pending } = approvalState(files);
  const checks = validatePayload(pending!.payload, {
    pickupLocation: "warehouse",
    // TEST fixture: 500 g trouser + one 20 g bag, the measured 1-bag parcel 30×25×3.
    parcel: { weightG: 520, lengthCm: 30, breadthCm: 25, heightCm: 3, label: "poly-bag×1" },
  });
  const failed = checks.filter((c) => !c.ok);
  assert.deepEqual(failed, [], JSON.stringify(failed));
  assert.equal(pending!.payload.payment_method, "COD");
  assert.equal(pending!.payload.weight, 0.52);
  assert.equal(pending!.payload.pickup_location, "warehouse");
});

test("4. approved → the admin retry sends exactly ONE order and stops before the AWB", async () => {
  const { pending } = approvalState(files);
  assert.equal(approvePending(pending!.sha, files).ok, true);
  const r = await api(server.url, "POST", `/admin/orders/${orderId}/shipment`, { headers: { "x-admin-key": "test-admin-key" } });
  assert.equal(r.body.ok, true, r.body.message);
  assert.match(r.body.message, /Shiprocket order 9001 \(NEW; no courier assigned yet\)/);
  assert.equal(creates, 1);
  assert.equal(sha256(sentBody), pending!.sha, "exactly the approved bytes");
  const row = w.db.rows("shipments").find((s) => s.order_id === orderId)!;
  assert.equal(row.provider_order_id, "9001");
  assert.equal(row.stage, "order_created");
  assert.equal(row.waybill ?? null, null);
});

test("5. no duplicates, and never any shipment operation", async () => {
  await api(server.url, "POST", `/admin/orders/${orderId}/shipment`, { headers: { "x-admin-key": "test-admin-key" } });
  await api(server.url, "POST", "/admin/shipments/drain", { headers: { "x-admin-key": "test-admin-key" } });
  for (const action of ["pickup", "label", "manifest"]) {
    const r = await api(server.url, "POST", `/admin/orders/${orderId}/shipment/${action}`, { headers: { "x-admin-key": "test-admin-key" } });
    assert.notEqual(r.status, 200, `${action} must not succeed`);
  }
  assert.equal(creates, 1, "still exactly one Shiprocket order");
  assert.equal(srPaths().filter((p) => /assign|generate|manifests|cancel/.test(p)).length, 0, srPaths().join(", "));
  // A second order is refused by the gate even if someone approved it.
  assert.equal(decideCreateOrder(JSON.stringify({ order_id: "another" }), files).action, "refuse");
});
