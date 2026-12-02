import "./helpers/env-production-flow.js";
import { test, beforeEach, afterEach, before, after } from "node:test";
import assert from "node:assert/strict";
import { stubHost, json, outbound, resetNet, type StubRequest } from "./helpers/net.js";
import { newWorld, startServer, api, SHIP_ADDRESS, SHIP_EMAIL, CUSTOMER, type World } from "./helpers/world.js";
import { __liveTransportForTests, __resetShiprocketTokenForTests, __setShiprocketTransportForTests } from "../src/lib/shipping/providers/shiprocket/transport.js";
import { createShipmentForOrder } from "../src/services/shipping/createShipment.js";
import { runDueShipmentJobs } from "../src/services/shipping/jobs.js";
import { normalisedPhoneKey } from "../src/middleware/rateLimit.js";
import { safeEqual } from "../src/lib/safeEqual.js";

/**
 * CONROY's production order flow, end to end through the real application
 * code, with Shiprocket stubbed:
 *   checkout (COD) / verified payment (prepaid) → order saved → Shiprocket
 *   order created AUTOMATICALLY (no approval step) → ids stored → stop.
 * Never an AWB, courier, label, pickup or manifest. Never a duplicate.
 */

const HOST = "shiprocket-api.test";
type Mode = "ok" | "fail503" | "timeoutAfterCreate" | "reject422" | "invalidPin";
let mode: Mode = "ok";
let creates: Record<string, unknown>[] = [];
let srOrders: { id: number; channel_order_id: string }[] = [];
let w: World;
let server: { url: string; close: () => Promise<void> };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const srPaths = () => outbound.filter((r) => r.url.host === HOST).map((r) => `${r.method} ${r.url.pathname}`);
const forbidden = () => srPaths().filter((p) => /assign|generate|manifests|cancel/.test(p));
const CART = [{ productHandle: "linen-ivory", size: "32", quantity: 1 }];
const COD = (extra: Record<string, unknown> = {}) => ({ paymentMethod: "cod", email: SHIP_EMAIL, phone: CUSTOMER, items: CART, shipAddress: SHIP_ADDRESS, ...extra });

function shiprocket(req: StubRequest): Response {
  const p = req.url.pathname;
  if (p.endsWith("/auth/login")) return json({ token: "t" });
  if (p.endsWith("/courier/serviceability/")) {
    if (mode === "invalidPin") return json({ status: 404, message: "Invalid Pincode: 311210" });
    return json({ data: { available_courier_companies: [{ courier_company_id: 51, courier_name: "Delhivery Air", rate: 90, cod: 1, blocked: 0 }], recommended_courier_company_id: 51 } });
  }
  if (p === "/v1/external/orders" && req.method === "GET") {
    const ref = req.url.searchParams.get("search");
    return json({ data: srOrders.filter((o) => o.channel_order_id === ref).map((o) => ({ ...o, status: "NEW", shipments: [{ id: o.id + 100, awb: "", courier: "" }] })) });
  }
  if (p === "/v1/external/orders/create/adhoc") {
    if (mode === "fail503") return json({ message: "Shiprocket is down" }, 503);
    if (mode === "reject422") return json({ message: "Invalid data", errors: { billing_pincode: ["The billing pincode is invalid."] } }, 422);
    const body = JSON.parse(req.body) as Record<string, unknown>;
    creates.push(body);
    const id = 7000 + creates.length;
    srOrders.push({ id, channel_order_id: String(body.order_id) });
    // Created on Shiprocket's side, but the reply is lost.
    if (mode === "timeoutAfterCreate") throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
    return json({ order_id: id, shipment_id: id + 100, status: "NEW", status_code: 1, awb_code: "" });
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
  mode = "ok";
  creates = [];
  srOrders = [];
  resetNet();
  __resetShiprocketTokenForTests();
  server = await startServer();
});
afterEach(async () => server.close());

async function shipmentFor(orderId: string, until: (s: Record<string, unknown> | undefined) => boolean) {
  for (let i = 0; i < 150; i++) {
    const s = w.db.rows("shipments").find((r) => r.order_id === orderId);
    if (until(s)) return s;
    await wait(20);
  }
  return w.db.rows("shipments").find((r) => r.order_id === orderId);
}
const jobFor = (orderId: string) => w.db.rows("shipment_jobs").find((j) => j.order_id === orderId && j.kind === "create");

// ── COD ───────────────────────────────────────────────────────────────────────

test("COD checkout → Shiprocket order created automatically, ids stored, no AWB/pickup", async () => {
  const res = await api(server.url, "POST", "/orders", { token: w.token(CUSTOMER), body: COD() });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const orderId = res.body.data.id as string;
  const s = await shipmentFor(orderId, (r) => r?.stage === "order_created");
  assert.equal(s?.stage, "order_created");
  assert.equal(s?.status, "Shiprocket Order Created");
  assert.equal(s?.provider_order_id, "7001");
  assert.equal(s?.provider_shipment_id, "7101");
  assert.ok(s?.provider_order_created_at);
  assert.equal(s?.waybill ?? null, null);
  assert.equal(creates.length, 1);
  assert.equal(creates[0].payment_method, "COD");
  assert.equal(creates[0].pickup_location, "warehouse");
  assert.equal(creates[0].billing_email, SHIP_EMAIL);
  assert.deepEqual(forbidden(), [], "no AWB, label, pickup, manifest or cancel");
  for (let i = 0; i < 50 && jobFor(orderId)?.state !== "done"; i++) await wait(20);
  assert.equal(jobFor(orderId)?.state, "done", "the job is complete — not left to retry");
});

test("COD: prices, discount and total come from the server, never the browser", async () => {
  const res = await api(server.url, "POST", "/orders", { token: w.token(CUSTOMER), body: COD({ total: 1, discount: 99999, subtotal: 1, items: [{ ...CART[0], price: 1 }] }) });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const order = w.db.rows("orders")[0];
  assert.equal(order.subtotal, 1999, "catalogue price, not the 1 sent");
  assert.ok(Number(order.discount ?? 0) < 1999);
});

test("COD: 2 units → 2 plastic bags, unit weight × 2 + bag weight × 2, the measured 2-bag parcel; an unmeasured bag count is refused clearly", async () => {
  const two = await api(server.url, "POST", "/orders", { token: w.token(CUSTOMER), body: COD({ items: [{ ...CART[0], quantity: 2 }] }) });
  const s2 = await shipmentFor(two.body.data.id, (r) => r?.stage === "order_created");
  // TEST fixture: 450 g product, 20 g bag, measured 2-bag parcel 30×25×6.
  assert.equal(s2?.declared_g, 2 * 450 + 2 * 20);
  assert.equal(creates[0].weight, (2 * 450 + 2 * 20) / 1000);
  assert.deepEqual([creates[0].length, creates[0].breadth, creates[0].height], [30, 25, 6]);
  for (const p of w.db.table("products")) p.stock = 50;
  const four = await api(server.url, "POST", "/orders", { token: w.token(CUSTOMER), body: COD({ items: [{ ...CART[0], quantity: 4 }] }) });
  const s4 = await shipmentFor(four.body.data.id, (r) => r?.status === "failed");
  assert.match(String(s4?.last_error), /Parcel dimensions for 4 bags are not configured/);
  assert.equal(creates.length, 1, "nothing sent for the 4-bag order");
});

// ── validation ────────────────────────────────────────────────────────────────

test("checkout validation: missing email, invalid PIN, missing address, empty cart → 422 naming the field; nothing saved", async () => {
  const cases: [Record<string, unknown>, string][] = [
    [COD({ email: "" }), "email"],
    [COD({ email: undefined }), "email"],
    [COD({ email: "not-an-email" }), "email"],
    [COD({ shipAddress: { ...SHIP_ADDRESS, pincode: "12345" } }), "shipAddress.pincode"],
    [COD({ shipAddress: { ...SHIP_ADDRESS, pincode: "012345" } }), "shipAddress.pincode"],
    [COD({ shipAddress: undefined }), "shipAddress"],
    [COD({ items: [] }), "items"],
  ];
  for (const [body, field] of cases) {
    const res = await api(server.url, "POST", "/orders", { token: w.token(CUSTOMER), body });
    assert.equal(res.status, 422, JSON.stringify(res.body));
    assert.ok((res.body.details as { path: string }[]).some((d) => d.path === field), `${field}: ${JSON.stringify(res.body.details)}`);
  }
  assert.equal(w.db.rows("orders").length, 0);
  assert.equal(creates.length, 0);
});

test("unknown product or size → refused with a clear message", async () => {
  const res = await api(server.url, "POST", "/orders", { token: w.token(CUSTOMER), body: COD({ items: [{ productHandle: "no-such-thing", size: "32", quantity: 1 }] }) });
  assert.ok(res.status >= 400 && res.status < 500, JSON.stringify(res.body));
  assert.equal(w.db.rows("orders").length, 0);
});

test("a PIN Shiprocket says is invalid is stopped before anything is created in Shiprocket", async () => {
  mode = "invalidPin";
  const res = await api(server.url, "POST", "/orders", { token: w.token(CUSTOMER), body: COD({ shipAddress: { ...SHIP_ADDRESS, pincode: "311210" } }) });
  const s = await shipmentFor(res.body.data.id, (r) => r?.status === "failed");
  assert.match(String(s?.last_error), /No courier can deliver to 311210/);
  assert.equal(creates.length, 0);
});

// ── duplicates ───────────────────────────────────────────────────────────────

test("duplicate Place Order (same Idempotency-Key, sequential AND concurrent) → one order, one Shiprocket order", async () => {
  const key = "ck_" + "a".repeat(24);
  const send = () => api(server.url, "POST", "/orders", { token: w.token(CUSTOMER), body: COD(), headers: { "Idempotency-Key": key } });
  const first = await send();
  const [a, b] = await Promise.all([send(), send()]);
  assert.equal(first.status, 201);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.equal(a.body.data.id, first.body.data.id);
  assert.equal(b.body.data.id, first.body.data.id);
  assert.equal(w.db.rows("orders").length, 1);
  await shipmentFor(first.body.data.id, (r) => r?.stage === "order_created");
  assert.equal(creates.length, 1);
});

test("a malformed Idempotency-Key is refused", async () => {
  const res = await api(server.url, "POST", "/orders", { token: w.token(CUSTOMER), body: COD(), headers: { "Idempotency-Key": "short" } });
  assert.equal(res.status, 400);
  assert.equal(w.db.rows("orders").length, 0);
});

test("re-running the booking (admin button, job runner) never creates a second Shiprocket order", async () => {
  const res = await api(server.url, "POST", "/orders", { token: w.token(CUSTOMER), body: COD() });
  const orderId = res.body.data.id as string;
  await shipmentFor(orderId, (r) => r?.stage === "order_created");
  const again = await createShipmentForOrder(orderId);
  const admin = await api(server.url, "POST", `/admin/orders/${orderId}/shipment`, { headers: { "x-admin-key": "test-admin-key" } });
  await runDueShipmentJobs();
  assert.equal(again.alreadyCreated, true);
  assert.equal(admin.status, 200);
  assert.match(String(admin.body.message), /already exists/);
  assert.equal(creates.length, 1);
});

// ── Shiprocket failures ──────────────────────────────────────────────────────

test("Shiprocket down (5xx) → order kept, shipment failed + queued for retry; the retry creates it ONCE", async () => {
  mode = "fail503";
  const res = await api(server.url, "POST", "/orders", { token: w.token(CUSTOMER), body: COD() });
  assert.equal(res.status, 201, "the customer's order is saved regardless");
  const orderId = res.body.data.id as string;
  const failed = await shipmentFor(orderId, (r) => r?.status === "failed");
  assert.equal(failed?.provider_order_id ?? null, null);
  for (let i = 0; i < 50 && jobFor(orderId)?.state === "running"; i++) await wait(20);
  assert.equal(jobFor(orderId)?.state, "queued", "transient: queued for a retry, not dead");

  mode = "ok";
  const retry = await createShipmentForOrder(orderId);
  assert.equal(retry.ok, true, retry.message);
  assert.equal(creates.length, 1);
});

test("timeout AFTER Shiprocket created the order → the retry adopts it, never creates a second", async () => {
  mode = "timeoutAfterCreate";
  const res = await api(server.url, "POST", "/orders", { token: w.token(CUSTOMER), body: COD() });
  const orderId = res.body.data.id as string;
  await shipmentFor(orderId, (r) => r?.status === "failed");
  assert.equal(creates.length, 1, "it exists in Shiprocket");
  mode = "ok";
  const retry = await createShipmentForOrder(orderId);
  assert.equal(retry.ok, true, retry.message);
  assert.match(retry.message, /Recovered the existing Shiprocket order/);
  assert.equal(creates.length, 1, "no duplicate");
  assert.equal(w.db.rows("shipments").find((s) => s.order_id === orderId)?.provider_order_id, "7001");
});

test("Shiprocket rejects the data (422) → permanent failure with Shiprocket's reason, no retry loop", async () => {
  mode = "reject422";
  const res = await api(server.url, "POST", "/orders", { token: w.token(CUSTOMER), body: COD() });
  const orderId = res.body.data.id as string;
  const s = await shipmentFor(orderId, (r) => r?.status === "failed");
  assert.match(String(s?.last_error), /billing pincode is invalid/);
  for (let i = 0; i < 50 && jobFor(orderId)?.state === "running"; i++) await wait(20);
  assert.equal(jobFor(orderId)?.state, "dead");
});

// ── prepaid ──────────────────────────────────────────────────────────────────

async function startPayment(): Promise<string> {
  const start = await api(server.url, "POST", "/payments/razorpay/order", { token: w.token(CUSTOMER), body: { items: CART, email: SHIP_EMAIL, phone: CUSTOMER, shipAddress: SHIP_ADDRESS, fullName: SHIP_ADDRESS.name } });
  assert.equal(start.status < 300, true, JSON.stringify(start.body));
  return start.body.orderId as string;
}

test("prepaid: nothing goes to Shiprocket until the payment is verified; then exactly one Prepaid order", async () => {
  const rpOrder = await startPayment();
  await wait(50);
  assert.equal(creates.length, 0, "no Shiprocket order before payment");
  assert.equal(w.db.rows("orders").length, 0);
  const pay = w.razorpay.pay(rpOrder);
  const verify = await api(server.url, "POST", "/payments/razorpay/verify", {
    token: w.token(CUSTOMER),
    body: { razorpayOrderId: rpOrder, razorpayPaymentId: pay.id, razorpaySignature: w.razorpay.sign(rpOrder, pay.id), shipAddress: SHIP_ADDRESS, email: SHIP_EMAIL },
  });
  assert.equal(verify.status < 300, true, JSON.stringify(verify.body));
  const orderId = w.db.rows("orders")[0].id as string;
  await shipmentFor(orderId, (r) => r?.stage === "order_created");
  assert.equal(creates.length, 1);
  assert.equal(creates[0].payment_method, "Prepaid");
});

test("prepaid: a forged signature or a failed payment never reaches Shiprocket", async () => {
  const rpOrder = await startPayment();
  const pay = w.razorpay.pay(rpOrder, { status: "failed", captured: false });
  const forged = await api(server.url, "POST", "/payments/razorpay/verify", {
    token: w.token(CUSTOMER),
    body: { razorpayOrderId: rpOrder, razorpayPaymentId: pay.id, razorpaySignature: "forged", shipAddress: SHIP_ADDRESS, email: SHIP_EMAIL },
  });
  assert.ok(forged.status >= 400);
  const failed = await api(server.url, "POST", "/payments/razorpay/verify", {
    token: w.token(CUSTOMER),
    body: { razorpayOrderId: rpOrder, razorpayPaymentId: pay.id, razorpaySignature: w.razorpay.sign(rpOrder, pay.id), shipAddress: SHIP_ADDRESS, email: SHIP_EMAIL },
  });
  assert.ok(failed.status >= 400, JSON.stringify(failed.body));
  await wait(50);
  assert.equal(w.db.rows("orders").filter((o) => o.status === "paid").length, 0);
  assert.equal(creates.length, 0);
});

// ── security helpers ─────────────────────────────────────────────────────────

test("rate limit: one phone number written three ways shares ONE budget", () => {
  assert.equal(normalisedPhoneKey("98765 43210"), "phone:9876543210");
  assert.equal(normalisedPhoneKey("+919876543210"), "phone:9876543210");
  assert.equal(normalisedPhoneKey("09876543210"), "phone:9876543210");
  assert.equal(normalisedPhoneKey(""), null);
});

test("admin key / cron secret comparison is exact (constant-time)", () => {
  assert.equal(safeEqual("abc", "abc"), true);
  assert.equal(safeEqual("abc", "abd"), false);
  assert.equal(safeEqual("abc", "abcd"), false);
  assert.equal(safeEqual("", ""), false);
  assert.equal(safeEqual(undefined, "x"), false);
});

test("admin endpoints need the key", async () => {
  assert.equal((await api(server.url, "GET", "/admin/orders")).status, 401);
  assert.equal((await api(server.url, "GET", "/admin/orders", { headers: { "x-admin-key": "wrong" } })).status, 401);
  assert.equal((await api(server.url, "GET", "/admin/orders", { headers: { "x-admin-key": "test-admin-key" } })).status, 200);
});
