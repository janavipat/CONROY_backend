import "./helpers/env-production-flow.js";
import { test, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { stubHost, json, outbound, resetNet, type StubRequest } from "./helpers/net.js";
import { newWorld, startServer, api, SHIP_ADDRESS, SHIP_EMAIL, CUSTOMER, OTHER_CUSTOMER, type World } from "./helpers/world.js";
import { __liveTransportForTests, __resetShiprocketTokenForTests, __setShiprocketTransportForTests } from "../src/lib/shipping/providers/shiprocket/transport.js";

/**
 * Stock (reserve at confirmation, release exactly once) and cancellation
 * synchronised with Shiprocket, through the real application code. Shiprocket
 * is a stubbed host with order state; nothing real is reached.
 */

const HOST = "shiprocket-api.test";
let cancelMode: "ok" | "timeout" = "ok";
let srOrders: { id: number; channel_order_id: string; status: string }[] = [];
let cancelCalls = 0;
let w: World;
let server: { url: string; close: () => Promise<void> };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const CART = [{ productHandle: "linen-ivory", size: "32", quantity: 1 }];
const stock = (handle = "linen-ivory") => Number(w.db.table("products").find((p) => p.handle === handle)?.stock);
const COD = (extra: Record<string, unknown> = {}) => ({ paymentMethod: "cod", email: SHIP_EMAIL, phone: CUSTOMER, items: CART, shipAddress: SHIP_ADDRESS, ...extra });
const order = (phone = CUSTOMER, extra: Record<string, unknown> = {}) => api(server.url, "POST", "/orders", { token: w.token(phone), body: COD({ phone, ...extra }) });
const cancel = (id: string, phone = CUSTOMER) =>
  api(server.url, "PATCH", `/orders/${id}/cancel`, { token: w.token(phone), body: { reason: "Changed my mind", phone } });

function shiprocket(req: StubRequest): Response {
  const p = req.url.pathname;
  if (p.endsWith("/auth/login")) return json({ token: "t" });
  if (p.endsWith("/courier/serviceability/")) {
    return json({ data: { available_courier_companies: [{ courier_company_id: 51, courier_name: "Delhivery Air", rate: 90, cod: 1, blocked: 0 }], recommended_courier_company_id: 51 } });
  }
  if (p === "/v1/external/orders" && req.method === "GET") {
    const ref = req.url.searchParams.get("search");
    return json({ data: srOrders.filter((o) => o.channel_order_id === ref).map((o) => ({ ...o, shipments: [{ id: o.id + 100, awb: "", courier: "" }] })) });
  }
  const show = p.match(/^\/v1\/external\/orders\/show\/(\d+)$/);
  if (show) {
    const o = srOrders.find((x) => x.id === Number(show[1]));
    return o ? json({ data: { id: o.id, status: o.status } }) : json({ message: "Not found" }, 404);
  }
  if (p === "/v1/external/orders/create/adhoc") {
    const body = JSON.parse(req.body) as Record<string, unknown>;
    const id = 8000 + srOrders.length + 1;
    srOrders.push({ id, channel_order_id: String(body.order_id), status: "NEW" });
    return json({ order_id: id, shipment_id: id + 100, status: "NEW" });
  }
  if (p === "/v1/external/orders/cancel") {
    cancelCalls++;
    if (cancelMode === "timeout") throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
    for (const id of (JSON.parse(req.body) as { ids: number[] }).ids) {
      const o = srOrders.find((x) => x.id === id);
      if (o) o.status = "CANCELED";
    }
    return json({ status_code: 200, message: "Order cancelled successfully." });
  }
  return json({ message: `unexpected ${req.method} ${p}` }, 500);
}

before(() => {
  stubHost(HOST, shiprocket);
  __setShiprocketTransportForTests(__liveTransportForTests());
});
after(() => __setShiprocketTransportForTests(null));
beforeEach(async () => {
  w = newWorld();
  cancelMode = "ok";
  srOrders = [];
  cancelCalls = 0;
  resetNet();
  __resetShiprocketTokenForTests();
  w.db.seed("users", [{ phone: OTHER_CUSTOMER, email: "other@example.test", full_name: "Other" }]);
  server = await startServer();
});
afterEach(async () => server.close());

async function createdInShiprocket(orderId: string) {
  for (let i = 0; i < 150; i++) {
    const s = w.db.rows("shipments").find((r) => r.order_id === orderId);
    if (s?.stage === "order_created") return s;
    await wait(20);
  }
  throw new Error("Shiprocket order was not created");
}

// ── stock ─────────────────────────────────────────────────────────────────────

test("missing inventory (stock 0) → refused before saving: 'out of stock'", async () => {
  w.db.table("products").find((p) => p.handle === "linen-ivory")!.stock = 0;
  const res = await order();
  assert.equal(res.status, 409);
  assert.match(res.body.error, /out of stock/);
  assert.equal(w.db.rows("orders").length, 0);
});

test("existing stock is used and reduced on confirmation (10 → 8 for 2 units), recorded on the order", async () => {
  assert.equal(stock(), 10);
  const res = await order(CUSTOMER, { items: [{ ...CART[0], quantity: 2 }] });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.equal(stock(), 8);
  assert.ok(w.db.rows("orders")[0].stock_reserved_at);
});

test("more than in stock → 'only N left', nothing saved, stock untouched", async () => {
  w.db.table("products").find((p) => p.handle === "linen-ivory")!.stock = 1;
  const res = await order(CUSTOMER, { items: [{ ...CART[0], quantity: 2 }] });
  assert.equal(res.status, 409);
  assert.match(res.body.error, /Only 1 of .* left/);
  assert.equal(stock(), 1);
});

test("concurrent checkouts for the LAST unit: exactly one order, the other refused — no oversell", async () => {
  w.db.table("products").find((p) => p.handle === "linen-ivory")!.stock = 1;
  const [a, b] = await Promise.all([order(CUSTOMER), order(OTHER_CUSTOMER)]);
  const statuses = [a.status, b.status].sort();
  assert.deepEqual(statuses, [201, 409], JSON.stringify([a.body, b.body]));
  assert.equal(stock(), 0);
  assert.equal(w.db.rows("orders").length, 1, "the loser's order is not kept");
});

// ── cancellation ──────────────────────────────────────────────────────────────

test("cancel: Shiprocket order cancelled AND confirmed first, then the order; stock restored once", async () => {
  const res = await order();
  const id = res.body.data.id as string;
  await createdInShiprocket(id);
  assert.equal(stock(), 9);
  const c = await cancel(id);
  assert.equal(c.status, 200, JSON.stringify(c.body));
  assert.equal(cancelCalls, 1);
  assert.equal(srOrders[0].status, "CANCELED");
  const o = w.db.rows("orders")[0];
  assert.equal(o.status, "cancelled");
  assert.equal(o.fulfillment_status, "Cancelled");
  assert.equal(o.cancelled_by, "customer");
  assert.ok(o.stock_restored_at);
  assert.equal(w.db.rows("shipments")[0].status, "Cancelled");
  assert.equal(stock(), 10, "restored exactly");
  const paths = outbound.filter((r) => r.url.host === HOST).map((r) => `${r.method} ${r.url.pathname}`);
  assert.deepEqual(paths.slice(-3), [`GET /v1/external/orders/show/${srOrders[0].id}`, "POST /v1/external/orders/cancel", `GET /v1/external/orders/show/${srOrders[0].id}`]);
});

test("duplicate cancellation (sequential and concurrent): one cancel, stock restored ONCE", async () => {
  const res = await order(CUSTOMER, { items: [{ ...CART[0], quantity: 3 }] });
  const id = res.body.data.id as string;
  await createdInShiprocket(id);
  assert.equal(stock(), 7);
  const [a, b] = await Promise.all([cancel(id), cancel(id)]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409], JSON.stringify([a.body, b.body]));
  const again = await cancel(id);
  assert.equal(again.status, 409);
  assert.match(again.body.error, /already cancelled/);
  assert.equal(stock(), 10, "3 units back, once");
});

test("Shiprocket unreachable on cancel → 503; order, shipment and stock all unchanged", async () => {
  const res = await order();
  const id = res.body.data.id as string;
  await createdInShiprocket(id);
  cancelMode = "timeout";
  const c = await cancel(id);
  assert.equal(c.status, 503, JSON.stringify(c.body));
  const o = w.db.rows("orders")[0];
  assert.notEqual(o.status, "cancelled");
  assert.equal(o.stock_restored_at ?? null, null);
  assert.equal(w.db.rows("shipments")[0].stage, "order_created");
  assert.equal(stock(), 9);
});

test("a shipped order is not cancelled through this flow (→ return); Shiprocket not called", async () => {
  const res = await order();
  const id = res.body.data.id as string;
  await createdInShiprocket(id);
  w.db.table("orders")[0].fulfillment_status = "Shipped";
  const c = await cancel(id);
  assert.equal(c.status, 409);
  assert.match(c.body.error, /return/);
  assert.equal(cancelCalls, 0);
  assert.equal(stock(), 9);
});

test("an order already picked up in Shiprocket is refused with the courier's status", async () => {
  const res = await order();
  const id = res.body.data.id as string;
  await createdInShiprocket(id);
  srOrders[0].status = "PICKED UP";
  const c = await cancel(id);
  assert.equal(c.status, 409);
  assert.equal(cancelCalls, 0);
});

// ── ownership + sign-in ──────────────────────────────────────────────────────

test("ownership: another signed-in customer can't cancel (even naming the owner's phone); guests can't at all", async () => {
  const res = await order();
  const id = res.body.data.id as string;
  const other = await api(server.url, "PATCH", `/orders/${id}/cancel`, { token: w.token(OTHER_CUSTOMER), body: { reason: "x", phone: CUSTOMER } });
  assert.equal(other.status, 403);
  const guest = await api(server.url, "PATCH", `/orders/${id}/cancel`, { body: { reason: "x", phone: CUSTOMER } });
  assert.equal(guest.status, 401);
  assert.notEqual(w.db.rows("orders")[0].status, "cancelled");
});

test("ownership: order history and order detail only ever show the session's own orders", async () => {
  const mine = await order(CUSTOMER);
  await order(OTHER_CUSTOMER);
  const list = await api(server.url, "GET", `/orders?phone=${encodeURIComponent(OTHER_CUSTOMER)}`, { token: w.token(CUSTOMER) });
  assert.equal(list.status, 200);
  assert.deepEqual(list.body.data.map((o: { phone: string }) => o.phone), [CUSTOMER]);
  const theirs = w.db.rows("orders").find((o) => o.phone === OTHER_CUSTOMER)!;
  assert.equal((await api(server.url, "GET", `/orders/${theirs.id}`, { token: w.token(CUSTOMER) })).status, 404);
  assert.equal((await api(server.url, "GET", `/orders/${mine.body.data.id}`, { token: w.token(CUSTOMER) })).status, 200);
  assert.equal((await api(server.url, "GET", `/orders?phone=${encodeURIComponent(CUSTOMER)}`)).status, 401, "enforce: no session, no history");
});

test("guest checkout is rejected (401) — signed-in checkout works", async () => {
  const guest = await api(server.url, "POST", "/orders", { body: COD() });
  assert.equal(guest.status, 401);
  assert.equal(guest.body.code, "SIGN_IN_REQUIRED");
  assert.equal((await order()).status, 201);
});

// ── admin cancel ─────────────────────────────────────────────────────────────

test("admin cancel: same flow — Shiprocket first, stock once, recorded as admin", async () => {
  const res = await order();
  const id = res.body.data.id as string;
  await createdInShiprocket(id);
  const noKey = await api(server.url, "POST", `/admin/orders/${id}/cancel`, { body: { reason: "Out of fabric" } });
  assert.equal(noKey.status, 401);
  const c = await api(server.url, "POST", `/admin/orders/${id}/cancel`, { headers: { "x-admin-key": "test-admin-key" }, body: { reason: "Out of fabric" } });
  assert.equal(c.status, 200, JSON.stringify(c.body));
  assert.equal(w.db.rows("orders")[0].cancelled_by, "admin");
  assert.equal(cancelCalls, 1);
  assert.equal(stock(), 10);
});

// ── prepaid + stock ──────────────────────────────────────────────────────────

test("prepaid: out of stock is refused BEFORE payment starts", async () => {
  w.db.table("products").find((p) => p.handle === "linen-ivory")!.stock = 0;
  const start = await api(server.url, "POST", "/payments/razorpay/order", { token: w.token(CUSTOMER), body: { items: CART } });
  assert.equal(start.status, 409);
  assert.equal(w.db.rows("payment_intents").length, 0);
});

test("prepaid: stock gone between payment start and confirmation → order kept, flagged out_of_stock, NOT sent to Shiprocket", async () => {
  const start = await api(server.url, "POST", "/payments/razorpay/order", { token: w.token(CUSTOMER), body: { items: CART, email: SHIP_EMAIL, shipAddress: SHIP_ADDRESS } });
  assert.equal(start.status < 300, true, JSON.stringify(start.body));
  w.db.table("products").find((p) => p.handle === "linen-ivory")!.stock = 0; // someone else bought the last one
  const pay = w.razorpay.pay(start.body.orderId);
  const v = await api(server.url, "POST", "/payments/razorpay/verify", {
    token: w.token(CUSTOMER),
    body: { razorpayOrderId: start.body.orderId, razorpayPaymentId: pay.id, razorpaySignature: w.razorpay.sign(start.body.orderId, pay.id), shipAddress: SHIP_ADDRESS, email: SHIP_EMAIL },
  });
  assert.equal(v.status < 300, true, JSON.stringify(v.body));
  await wait(100);
  assert.equal(w.db.rows("orders").length, 1, "the paid order is kept");
  assert.equal(w.db.rows("payment_anomalies").find((a) => a.kind === "out_of_stock") !== undefined, true);
  assert.equal(srOrders.length, 0, "not sent to Shiprocket");
  assert.equal(stock(), 0, "never negative");
});
