import "./helpers/env.js";
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { newWorld, startServer, api, SHIP_ADDRESS, type World } from "./helpers/world.js";
import { reconcilePendingPayments } from "../src/services/payments/razorpayPayments.js";
import { createShipmentForOrder } from "../src/services/shipping/createShipment.js";

/**
 * Payment integrity: forged "paid" orders, missing/invalid payment details,
 * amount and capture checks, duplicate requests and payment webhooks.
 */

let server: Awaited<ReturnType<typeof startServer>>;
let w: World;
before(async () => (server = await startServer()));
after(async () => server.close());
beforeEach(() => (w = newWorld()));

const CART = [{ productHandle: "linen-ivory", size: "32", quantity: 1 }];

async function startPayment() {
  const res = await api(server.url, "POST", "/payments/razorpay/order", {
    token: w.token(),
    body: { items: CART, shipAddress: SHIP_ADDRESS, fullName: "Asha Patel" },
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body as { orderId: string; amount: number; currency: string; discount: number };
}

function verifyBody(orderId: string, paymentId: string, extra: Record<string, unknown> = {}) {
  return { razorpayOrderId: orderId, razorpayPaymentId: paymentId, razorpaySignature: w.razorpay.sign(orderId, paymentId), shipAddress: SHIP_ADDRESS, ...extra };
}

/* ── Forged paid orders ─────────────────────────────────────────────────── */

test("T1: POST /orders without a payment method is rejected", async () => {
  const res = await api(server.url, "POST", "/orders", { token: w.token(), body: { items: CART, shipAddress: SHIP_ADDRESS } });
  assert.equal(res.status, 422);
  assert.equal(w.db.rows("orders").length, 0);
});

test("T2: POST /orders as 'online' (no payment) is rejected — no paid order, no shipment", async () => {
  const res = await api(server.url, "POST", "/orders", { token: w.token(), body: { paymentMethod: "online", items: CART, shipAddress: SHIP_ADDRESS } });
  assert.equal(res.status, 400);
  assert.equal(w.db.rows("orders").length, 0);
  assert.equal(w.delhivery.creates.length, 0);
});

test("T3: COD is accepted as cod_pending and ships as COD", async () => {
  const res = await api(server.url, "POST", "/orders", { token: w.token(), body: { paymentMethod: "cod", items: CART, shipAddress: SHIP_ADDRESS } });
  assert.equal(res.status, 201);
  assert.equal(w.db.rows("orders")[0].status, "cod_pending");
  assert.equal((w.delhivery.creates[0] as any).shipments[0].payment_mode, "COD");
});

test("T19: a 'paid' order without a verified payment is never shipped", async () => {
  const order = w.seedOrder({ status: "paid", razorpay_payment_id: null });
  const out = await createShipmentForOrder(order.id as string);
  assert.equal(out.ok, false);
  assert.equal(out.classification, "permanent");
  assert.equal(w.delhivery.creates.length, 0);
});

test("unauthenticated payment requests are refused", async () => {
  const res = await api(server.url, "POST", "/payments/razorpay/order", { body: { items: CART } });
  assert.equal(res.status, 401);
});

/* ── Verification ───────────────────────────────────────────────────────── */

test("T4: verify with missing payment details → 422, nothing created", async () => {
  const res = await api(server.url, "POST", "/payments/razorpay/verify", { token: w.token(), body: { razorpayOrderId: "order_x" } });
  assert.equal(res.status, 422);
  assert.equal(w.db.rows("orders").length, 0);
});

test("T5: invalid signature → 400, nothing created", async () => {
  const { orderId } = await startPayment();
  const pay = w.razorpay.pay(orderId);
  const res = await api(server.url, "POST", "/payments/razorpay/verify", {
    token: w.token(),
    body: { ...verifyBody(orderId, pay.id), razorpaySignature: "deadbeef".repeat(8) },
  });
  assert.equal(res.status, 400);
  assert.equal(w.db.rows("orders").length, 0);
});

test("T6: valid signature for a Razorpay order we never created → 404", async () => {
  const res = await api(server.url, "POST", "/payments/razorpay/verify", { token: w.token(), body: verifyBody("order_UNKNOWN", "pay_UNKNOWN") });
  assert.equal(res.status, 404);
});

test("happy path: verified, captured payment creates ONE paid order from the stored cart and ships it prepaid", async () => {
  const { orderId, amount, discount } = await startPayment();
  // Server-priced: list price minus any standing campaign discount, in paise.
  assert.equal(amount, (1999 - discount) * 100);
  const pay = w.razorpay.pay(orderId);

  // T9: forged items in the verify body are ignored.
  const forged = { items: [{ productHandle: "linen-ivory", size: "32", quantity: 9 }] };
  const res = await api(server.url, "POST", "/payments/razorpay/verify", { token: w.token(), body: verifyBody(orderId, pay.id, forged) });
  assert.equal(res.status, 201, JSON.stringify(res.body));

  const orders = w.db.rows("orders");
  assert.equal(orders.length, 1);
  assert.equal(orders[0].status, "paid");
  assert.equal(orders[0].razorpay_payment_id, pay.id);
  assert.equal(orders[0].subtotal, 1999);
  assert.deepEqual(w.db.rows("order_items").map((i) => i.quantity), [1], "stored cart, not the forged one");
  assert.equal((w.delhivery.creates[0] as any).shipments[0].payment_mode, "Prepaid");
  assert.equal(w.db.rows("payment_intents")[0].status, "paid");
});

test("T10: duplicate verify (sequential and concurrent) → exactly one order and one shipment", async () => {
  const { orderId } = await startPayment();
  const pay = w.razorpay.pay(orderId);
  const body = verifyBody(orderId, pay.id);

  const results = await Promise.all([1, 2, 3].map(() => api(server.url, "POST", "/payments/razorpay/verify", { token: w.token(), body })));
  const again = await api(server.url, "POST", "/payments/razorpay/verify", { token: w.token(), body });

  for (const r of [...results, again]) assert.ok([200, 201, 409].includes(r.status), `unexpected ${r.status}`);
  assert.equal(again.status, 200);
  assert.equal(again.body.idempotent, true);
  assert.equal(w.db.rows("orders").length, 1);
  assert.equal(w.delhivery.creates.length, 1);
});

test("T8: amount mismatch → not paid, recorded on the intent for a refund decision", async () => {
  const { orderId } = await startPayment();
  const pay = w.razorpay.pay(orderId, { amount: 100 });
  const res = await api(server.url, "POST", "/payments/razorpay/verify", { token: w.token(), body: verifyBody(orderId, pay.id) });
  assert.equal(res.status, 400);
  assert.equal(w.db.rows("orders").length, 0);
  const [intent] = w.db.rows("payment_intents");
  assert.equal(intent.status, "needs_review", "kept out of automatic retries for a person");
  assert.match(String(intent.last_error), /MISMATCH/);
});

test("T7: authorized-but-not-captured payment → 409, no order yet", async () => {
  const { orderId } = await startPayment();
  const pay = w.razorpay.pay(orderId, { status: "authorized", captured: false });
  const res = await api(server.url, "POST", "/payments/razorpay/verify", { token: w.token(), body: verifyBody(orderId, pay.id) });
  assert.equal(res.status, 409);
  assert.equal(w.db.rows("orders").length, 0);
});

test("a second captured payment for an already-paid order is flagged, not turned into a second order", async () => {
  const { orderId } = await startPayment();
  const first = w.razorpay.pay(orderId);
  await api(server.url, "POST", "/payments/razorpay/verify", { token: w.token(), body: verifyBody(orderId, first.id) });
  const second = w.razorpay.pay(orderId);
  const res = await api(server.url, "POST", "/payments/razorpay/verify", { token: w.token(), body: verifyBody(orderId, second.id) });
  assert.equal(res.status, 200);
  assert.equal(w.db.rows("orders").length, 1);
  assert.deepEqual(w.db.rows("payment_intents")[0].extra_payment_ids, [second.id]);
});

/* ── Webhooks ───────────────────────────────────────────────────────────── */

function webhook(event: string, orderId: string, paymentId: string) {
  const raw = JSON.stringify({ event, payload: { payment: { entity: { id: paymentId, order_id: orderId } } } });
  return { raw, signature: w.razorpay.webhookSignature(raw) };
}

test("T12: webhook with a bad signature → 400, nothing created", async () => {
  const { orderId } = await startPayment();
  const pay = w.razorpay.pay(orderId);
  const { raw } = webhook("payment.captured", orderId, pay.id);
  const res = await api(server.url, "POST", "/webhooks/razorpay", { raw, headers: { "x-razorpay-signature": "bad" } });
  assert.equal(res.status, 400);
  assert.equal(w.db.rows("orders").length, 0);
});

test("T11/T13: webhook before verify creates the order once; replays and the later verify are idempotent", async () => {
  const { orderId } = await startPayment();
  const pay = w.razorpay.pay(orderId);
  const { raw, signature } = webhook("payment.captured", orderId, pay.id);
  for (let i = 0; i < 3; i++) {
    const res = await api(server.url, "POST", "/webhooks/razorpay", { raw, headers: { "x-razorpay-signature": signature } });
    assert.equal(res.status, 200);
  }
  const v = await api(server.url, "POST", "/payments/razorpay/verify", { token: w.token(), body: verifyBody(orderId, pay.id) });
  assert.equal(v.status, 200);
  assert.equal(w.db.rows("orders").length, 1);
  assert.equal(w.delhivery.creates.length, 1);
  // The address captured with the intent made the webhook-created order shippable.
  assert.equal(w.db.rows("orders")[0].ship_pincode, SHIP_ADDRESS.pincode);
});

test("T14: payment.failed marks the intent failed and creates nothing", async () => {
  const { orderId } = await startPayment();
  const pay = w.razorpay.pay(orderId, { status: "failed", captured: false });
  const { raw, signature } = webhook("payment.failed", orderId, pay.id);
  const res = await api(server.url, "POST", "/webhooks/razorpay", { raw, headers: { "x-razorpay-signature": signature } });
  assert.equal(res.status, 200);
  assert.equal(w.db.rows("payment_intents")[0].status, "failed");
  assert.equal(w.db.rows("orders").length, 0);
});

test("T15: reconciliation recovers a captured payment whose callback never arrived", async () => {
  const { orderId } = await startPayment();
  w.razorpay.pay(orderId);
  // Age the intent past the reconciliation threshold.
  w.db.table("payment_intents")[0].created_at = new Date(Date.now() - 20 * 60_000).toISOString();
  const out = await reconcilePendingPayments();
  assert.equal(out.confirmed, 1);
  assert.equal(w.db.rows("orders").length, 1);
  assert.equal(w.db.rows("orders")[0].status, "paid");
});

test("fails closed when payment_intents has not been migrated", async () => {
  w.db.missingTables.add("payment_intents");
  const res = await api(server.url, "POST", "/payments/razorpay/order", { token: w.token(), body: { items: CART } });
  assert.equal(res.status, 503);
});
