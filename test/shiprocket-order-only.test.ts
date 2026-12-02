import "./helpers/env-order-only.js";
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { stubHost, allowPassThrough, json, outbound, resetNet } from "./helpers/net.js";
import { newWorld, type World } from "./helpers/world.js";
import { env } from "../src/config/env.js";
import {
  __liveTransportForTests,
  __resetShiprocketTokenForTests,
  __setShiprocketTransportForTests,
  ShiprocketWriteBlockedError,
} from "../src/lib/shipping/providers/shiprocket/transport.js";
import { createShipmentForOrder } from "../src/services/shipping/createShipment.js";
import { shiprocketProvider } from "../src/lib/shipping/providers/shiprocket/index.js";
import { isAllowedShiprocketRequest, CREATE_ORDER_PATH } from "../scripts/shiprocket-readonly.js";
import { approvalFiles, approvePending, decideCreateOrder, sha256 } from "../scripts/shiprocket-order-approval.js";

/**
 * ORDER-ONLY mode: one real Shiprocket order record, never an AWB, label,
 * pickup or manifest — and the local approval gate in front of it. All
 * against a stubbed Shiprocket host; nothing real is reached.
 */

const HOST = "shiprocket-api.test";
const live = __liveTransportForTests();
let w: World;
let orderCreates = 0;
const paths = () => outbound.filter((r) => r.url.host === HOST).map((r) => `${r.method} ${r.url.pathname}`);

function installShiprocket(orderId: () => string) {
  stubHost(HOST, (req) => {
    const p = req.url.pathname;
    if (p.endsWith("/auth/login")) return json({ token: "t" });
    if (p.endsWith("/courier/serviceability/")) {
      return json({ data: { available_courier_companies: [{ courier_company_id: 51, courier_name: "Blue Dart Air", rate: 90, cod: 1, blocked: 0 }], recommended_courier_company_id: 51 } });
    }
    if (p === CREATE_ORDER_PATH) {
      orderCreates++;
      return json({ order_id: 9001, shipment_id: 9101, status: "NEW", status_code: 1 });
    }
    if (p === "/v1/external/orders" && req.method === "GET") {
      return json({ data: orderCreates ? [{ id: 9001, channel_order_id: orderId(), status: "NEW", shipments: [{ id: 9101, awb: "", courier: "" }] }] : [] });
    }
    return json({ message: `unexpected ${req.method} ${p}` }, 500);
  });
}

beforeEach(() => {
  w = newWorld();
  orderCreates = 0;
  __resetShiprocketTokenForTests();
  resetNet();
  __setShiprocketTransportForTests(live);
});
afterEach(() => __setShiprocketTransportForTests(null));

test("order-only: the flags — order creation allowed, booking and pickup not", () => {
  assert.equal(env.shiprocketLiveOrderCreateAllowed, true);
  assert.equal(env.shiprocketLiveBookingAllowed, false);
  assert.equal(env.shiprocketPickupEnabled, false);
});

test("order-only: creates the Shiprocket order and stops — no AWB, label, pickup or manifest", async () => {
  let id = "";
  installShiprocket(() => id);
  const order = w.seedOrder();
  id = order.id as string;

  const r = await createShipmentForOrder(id);
  // Order-only is the production goal: a SUCCESS (the job completes, no retry).
  assert.equal(r.ok, true, r.message);
  assert.match(r.message, /Shiprocket order 9001 \(NEW; no courier assigned yet\)/);
  assert.equal(r.providerOrderId, "9001");
  assert.equal(r.waybill, undefined, "no AWB");

  assert.deepEqual(paths(), [
    "POST /v1/external/auth/login",
    "GET /v1/external/courier/serviceability/",
    "POST /v1/external/orders/create/adhoc",
  ]);
  const row = w.db.rows("shipments")[0];
  assert.equal(row.provider_order_id, "9001");
  assert.equal(row.provider_shipment_id, "9101");
  assert.equal(row.stage, "order_created");
  assert.equal(row.status, "Shiprocket Order Created");
  assert.ok(row.provider_order_created_at, "creation time recorded");
  assert.equal(row.last_error ?? null, null);
  assert.equal(row.waybill ?? null, null);
});

test("order-only: a retry finds the existing order and does NOT create a second one", async () => {
  let id = "";
  installShiprocket(() => id);
  const order = w.seedOrder();
  id = order.id as string;

  await createShipmentForOrder(id);
  const again = await createShipmentForOrder(id);
  const third = await createShipmentForOrder(id);
  assert.equal(again.ok, true);
  assert.equal(again.alreadyCreated, true);
  assert.equal(third.alreadyCreated, true);
  assert.equal(orderCreates, 1, "exactly one Shiprocket order");
  assert.equal(paths().filter((p) => p.includes("/courier/assign") || p.includes("/generate") || p.includes("/manifests")).length, 0);
});

test("order-only: the transport refuses every shipment operation (AWB, label, pickup, manifest, AWB-cancel), sending nothing", async () => {
  installShiprocket(() => "x");
  for (const p of [
    "/v1/external/courier/assign/awb",
    "/v1/external/courier/generate/label",
    "/v1/external/courier/generate/pickup",
    "/v1/external/manifests/generate",
    "/v1/external/manifests/print",
    "/v1/external/orders/cancel/shipment/awbs",
  ]) {
    await assert.rejects(live({ method: "POST", path: p, body: {} }), ShiprocketWriteBlockedError, p);
  }
  await assert.rejects(live({ method: "PATCH", path: CREATE_ORDER_PATH, body: {} }), ShiprocketWriteBlockedError);
  assert.equal(outbound.length, 0);

  // And through the provider: pickup, label and manifest are all refused.
  const ref = { waybill: "AWB1", providerOrderId: "9001", providerShipmentId: "9101" };
  assert.equal((await shiprocketProvider.requestPickup(ref)).ok, false);
  assert.equal((await shiprocketProvider.generateLabel(ref)).ok, false);
  assert.equal((await shiprocketProvider.generateManifest(ref)).ok, false);
  // Cancel by AWB (a booked shipment) is a booking operation: refused too.
  assert.notEqual((await shiprocketProvider.cancelBooking({ waybill: "AWB1", booked: true })).outcome, "cancelled");
  assert.equal(outbound.length, 0);
});

test("order-only: cancelling the Shiprocket ORDER is allowed — status read, cancel sent, result confirmed", async () => {
  let status = "NEW";
  let cancels = 0;
  stubHost(HOST, (req) => {
    const p = req.url.pathname;
    if (p.endsWith("/auth/login")) return json({ token: "t" });
    if (p === "/v1/external/orders/show/9001") return json({ data: { id: 9001, status } });
    if (p === "/v1/external/orders/cancel") {
      cancels++;
      status = "CANCELED";
      return json({ status_code: 200, message: "Order cancelled successfully." });
    }
    return json({ message: `unexpected ${req.method} ${p}` }, 500);
  });
  const r = await shiprocketProvider.cancelBooking({ providerOrderId: "9001", booked: true });
  assert.equal(r.outcome, "cancelled", r.message);
  assert.deepEqual(paths(), ["POST /v1/external/auth/login", "GET /v1/external/orders/show/9001", "POST /v1/external/orders/cancel", "GET /v1/external/orders/show/9001"]);
  // Duplicate: already cancelled → no second cancel request.
  const again = await shiprocketProvider.cancelBooking({ providerOrderId: "9001", booked: true });
  assert.equal(again.outcome, "cancelled");
  assert.equal(cancels, 1);
});

test("order-only: an order already with the courier is NOT cancelled (that's a return)", async () => {
  stubHost(HOST, (req) => {
    const p = req.url.pathname;
    if (p.endsWith("/auth/login")) return json({ token: "t" });
    if (p === "/v1/external/orders/show/9001") return json({ data: { id: 9001, status: "PICKED UP" } });
    return json({ message: "unexpected" }, 500);
  });
  const r = await shiprocketProvider.cancelBooking({ providerOrderId: "9001", booked: true });
  assert.equal(r.outcome, "in_transit");
  assert.equal(paths().filter((x) => x.includes("/orders/cancel")).length, 0, "no cancel request sent");
});

test("order-only: Shiprocket unreachable during cancel → 'failed' (nothing confirmed, caller changes nothing)", async () => {
  stubHost(HOST, (req) => {
    const p = req.url.pathname;
    if (p.endsWith("/auth/login")) return json({ token: "t" });
    if (p === "/v1/external/orders/show/9001") return json({ data: { id: 9001, status: "NEW" } });
    if (p === "/v1/external/orders/cancel") throw Object.assign(new Error("timeout"), { name: "TimeoutError" });
    return json({ message: "unexpected" }, 500);
  });
  const r = await shiprocketProvider.cancelBooking({ providerOrderId: "9001", booked: true });
  assert.equal(r.outcome, "failed");
});

test("local guard: create-order passes only in --create-one-order mode", () => {
  assert.equal(isAllowedShiprocketRequest("POST", CREATE_ORDER_PATH), false);
  assert.equal(isAllowedShiprocketRequest("POST", CREATE_ORDER_PATH, { allowCreateOrder: true }), true);
  for (const p of ["/v1/external/courier/assign/awb", "/v1/external/courier/generate/pickup", "/v1/external/courier/generate/label", "/v1/external/manifests/generate", "/v1/external/orders/cancel"]) {
    assert.equal(isAllowedShiprocketRequest("POST", p, { allowCreateOrder: true }), false, p);
  }
});

// ── the approval gate ───────────────────────────────────────────────────────

const tmp = mkdtempSync(path.join(tmpdir(), "conroy-approval-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
let k = 0;
const freshFiles = () => approvalFiles(path.join(tmp, `a${k++}`));

test("approval gate: held until the exact payload is approved, then sent ONCE, then refused forever", () => {
  const files = freshFiles();
  const body = JSON.stringify({ order_id: "ord-1", pickup_location: "warehouse", sub_total: 1699 });

  const first = decideCreateOrder(body, files);
  assert.equal(first.action, "hold");
  const pending = JSON.parse(readFileSync(files.pending, "utf8"));
  assert.equal(pending.sha, sha256(body));
  assert.equal(pending.payload.pickup_location, "warehouse");
  assert.equal(existsSync(files.sent), false);

  assert.equal(approvePending("0".repeat(64), files).ok, false, "wrong hash is not an approval");
  assert.equal(decideCreateOrder(body, files).action, "hold");

  assert.equal(approvePending(pending.sha, files).ok, true);
  assert.equal(decideCreateOrder(body, files).action, "send");
  assert.equal(existsSync(files.sent), true, "recorded before sending");

  assert.equal(decideCreateOrder(body, files).action, "refuse", "the same order again");
  assert.equal(decideCreateOrder(JSON.stringify({ order_id: "ord-2" }), files).action, "refuse", "any other order");
  assert.equal(approvePending(pending.sha, files).ok, false, "nothing more can be approved");
});

test("approval gate: a changed payload is held again, not sent", () => {
  const files = freshFiles();
  const body = JSON.stringify({ order_id: "ord-1", sub_total: 1699 });
  decideCreateOrder(body, files);
  approvePending(sha256(body), files);
  const changed = JSON.stringify({ order_id: "ord-1", sub_total: 1 });
  const d = decideCreateOrder(changed, files);
  assert.equal(d.action, "hold");
  assert.equal(existsSync(files.sent), false);
});

test("approval gate on the network guard: a held request never leaves the machine", async () => {
  const files = freshFiles();
  const host = "approval-guard.test";
  allowPassThrough(host, (req) => {
    const d = decideCreateOrder(req.body, files);
    return d.action === "send" ? json({ message: "would have been forwarded" }, 299) : json({ message: d.reason }, 409);
  });
  const res = await fetch(`https://${host}${CREATE_ORDER_PATH}`, { method: "POST", body: JSON.stringify({ order_id: "o" }) });
  assert.equal(res.status, 409);
  assert.match(((await res.json()) as { message: string }).message, /Held for approval/);
});

test("end to end: checkout attempt HELD → payload approved → retry sends exactly one order → nothing further", async () => {
  const files = freshFiles();
  let id = "";
  let sentBody = "";
  stubHost(HOST, (req) => {
    const p = req.url.pathname;
    if (p.endsWith("/auth/login")) return json({ token: "t" });
    if (p.endsWith("/courier/serviceability/")) {
      return json({ data: { available_courier_companies: [{ courier_company_id: 51, courier_name: "Blue Dart Air", rate: 90, cod: 1, blocked: 0 }], recommended_courier_company_id: 51 } });
    }
    if (p === "/v1/external/orders" && req.method === "GET") {
      return json({ data: orderCreates ? [{ id: 9001, channel_order_id: id, status: "NEW", shipments: [{ id: 9101, awb: "", courier: "" }] }] : [] });
    }
    if (p === CREATE_ORDER_PATH) {
      // The sandbox's approval gate, in front of the (stubbed) API.
      const d = decideCreateOrder(req.body, files);
      if (d.action !== "send") return json({ message: d.reason }, 409);
      orderCreates++;
      sentBody = req.body;
      return json({ order_id: 9001, shipment_id: 9101, status: "NEW" });
    }
    return json({ message: `unexpected ${req.method} ${p}` }, 500);
  });
  const order = w.seedOrder();
  id = order.id as string;

  // 1. The automatic attempt at checkout: held, nothing created.
  const held = await createShipmentForOrder(id);
  assert.equal(held.ok, false);
  assert.match(held.message, /Held for approval/);
  assert.equal(orderCreates, 0);
  const pending = JSON.parse(readFileSync(files.pending, "utf8"));
  assert.equal(pending.orderId, id);
  assert.equal(pending.payload.pickup_location, env.SHIPROCKET_PICKUP_LOCATION);

  // 2. Still not approved: a retry is held again.
  assert.match((await createShipmentForOrder(id)).message, /Held for approval/);
  assert.equal(orderCreates, 0);

  // 3. Approved → the retry sends the SAME payload, once, and stops before the AWB.
  assert.equal(approvePending(pending.sha, files).ok, true);
  const created = await createShipmentForOrder(id);
  assert.equal(created.ok, true, created.message);
  assert.match(created.message, /Shiprocket order 9001/);
  assert.equal(orderCreates, 1);
  assert.equal(sha256(sentBody), pending.sha, "exactly the approved bytes");

  // 4. Anything after that: found as existing, never created again, never booked.
  await createShipmentForOrder(id);
  assert.equal(orderCreates, 1);
  assert.equal(paths().filter((p) => /assign|generate|manifests|cancel/.test(p)).length, 0);
  assert.equal(w.db.rows("shipments")[0].stage, "order_created");
});

test("approval gate: a definitive Shiprocket rejection (422) releases the slot; success, 'already exists' and 5xx keep it", async () => {
  const { recordCreateReply } = await import("../scripts/shiprocket-order-approval.js");
  const sendOnce = (files: ReturnType<typeof freshFiles>, body: string) => {
    decideCreateOrder(body, files);
    approvePending(sha256(body), files);
    assert.equal(decideCreateOrder(body, files).action, "send");
  };
  // 422 validation error → nothing created → released; the same payload needs a NEW approval.
  let files = freshFiles();
  const body = JSON.stringify({ order_id: "o1", billing_pincode: 311210 });
  sendOnce(files, body);
  assert.equal(recordCreateReply(422, '{"message":"Invalid Pincode"}', files), "released");
  assert.equal(existsSync(files.sent), false);
  assert.equal(existsSync(files.approved), false);
  assert.equal(decideCreateOrder(body, files).action, "hold", "not sent again without a new approval");
  const fixed = JSON.stringify({ order_id: "o1", billing_pincode: 361210 });
  assert.equal(decideCreateOrder(fixed, files).action, "hold");
  approvePending(sha256(fixed), files);
  assert.equal(decideCreateOrder(fixed, files).action, "send");

  for (const [status, reply] of [[200, '{"order_id":1}'], [422, '{"message":"Order id already exists"}'], [500, "oops"], [0, ""]] as const) {
    files = freshFiles();
    sendOnce(files, body);
    assert.equal(recordCreateReply(status, reply, files), "kept", `HTTP ${status}`);
    assert.equal(decideCreateOrder(JSON.stringify({ order_id: "o2" }), files).action, "refuse");
  }
});
