import "./helpers/env.js";
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { newWorld, startServer, api, SHIP_ADDRESS, type World } from "./helpers/world.js";
import { reconcilePendingPayments, confirmRazorpayPayment } from "../src/services/payments/razorpayPayments.js";

/**
 * Payment edge cases from the pre-deployment review: concurrency between the
 * browser and the webhook, missing delivery details, expired intents,
 * reconciliation fairness, unknown/legacy payments and duplicate payments.
 */

let server: Awaited<ReturnType<typeof startServer>>;
let w: World;
before(async () => (server = await startServer()));
after(async () => server.close());
beforeEach(() => (w = newWorld()));

const CART = [{ productHandle: "linen-ivory", size: "32", quantity: 1 }];

async function start(withContact = true) {
  const res = await api(server.url, "POST", "/payments/razorpay/order", {
    token: w.token(),
    body: { items: CART, ...(withContact ? { shipAddress: SHIP_ADDRESS, fullName: "Asha Patel" } : {}) },
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.orderId as string;
}
const verify = (orderId: string, paymentId: string, extra: Record<string, unknown> = {}) =>
  api(server.url, "POST", "/payments/razorpay/verify", {
    token: w.token(),
    body: { razorpayOrderId: orderId, razorpayPaymentId: paymentId, razorpaySignature: w.razorpay.sign(orderId, paymentId), ...extra },
  });
function hook(event: string, orderId: string, paymentId: string) {
  const raw = JSON.stringify({ event, payload: { payment: { entity: { id: paymentId, order_id: orderId } } } });
  return api(server.url, "POST", "/webhooks/razorpay", { raw, headers: { "x-razorpay-signature": w.razorpay.webhookSignature(raw) } });
}

test("browser verify racing the webhook: both succeed (no 409), exactly one order", async () => {
  const orderId = await start();
  const pay = w.razorpay.pay(orderId);
  const results = await Promise.all([verify(orderId, pay.id), hook("payment.captured", orderId, pay.id), verify(orderId, pay.id), hook("order.paid", orderId, pay.id)]);
  for (const r of results) assert.ok([200, 201].includes(r.status), `status ${r.status}: ${JSON.stringify(r.body)}`);
  assert.equal(w.db.rows("orders").length, 1);
  assert.equal(w.delhivery.creates.length, 1);
});

test("webhook before delivery details exist → retried later (503), never an address-less order", async () => {
  const orderId = await start(false);
  const pay = w.razorpay.pay(orderId);
  const r = await hook("payment.captured", orderId, pay.id);
  assert.equal(r.status, 503, "Razorpay will retry");
  assert.equal(w.db.rows("orders").length, 0);
  // The browser then verifies with the details → a complete, shippable order.
  const v = await verify(orderId, pay.id, { shipAddress: SHIP_ADDRESS });
  assert.equal(v.status, 201);
  assert.equal(w.db.rows("orders")[0].ship_pincode, SHIP_ADDRESS.pincode);
});

test("after the grace period the order is created anyway and flagged; verify later fills the address and revives shipping", async () => {
  const orderId = await start(false);
  const pay = w.razorpay.pay(orderId);
  w.db.table("payment_intents")[0].created_at = new Date(Date.now() - 40 * 60_000).toISOString();
  const r = await hook("payment.captured", orderId, pay.id);
  assert.equal(r.status, 200);
  assert.equal(w.db.rows("orders").length, 1);
  assert.equal(w.db.rows("orders")[0].ship_pincode, undefined);
  assert.equal(w.db.rows("payment_anomalies").filter((a) => a.kind === "missing_contact").length, 1);
  assert.equal(w.delhivery.creates.length, 0, "can't ship without an address");

  const v = await verify(orderId, pay.id, { shipAddress: SHIP_ADDRESS });
  assert.equal(v.status, 200);
  assert.equal(w.db.rows("orders")[0].ship_pincode, SHIP_ADDRESS.pincode, "missing details filled, nothing overwritten");
  const job = w.db.rows("shipment_jobs").find((j) => j.kind === "create")!;
  assert.equal(job.state, "queued", "dead job revived");
});

test("an expired intent can still be confirmed when the payment is captured late", async () => {
  const orderId = await start();
  w.db.table("payment_intents")[0].status = "expired";
  const pay = w.razorpay.pay(orderId);
  const v = await verify(orderId, pay.id);
  assert.equal(v.status, 201);
  assert.equal(w.db.rows("orders").length, 1);
});

test("unknown Razorpay order (e.g. started before this release) is recorded as an anomaly, webhook acknowledged", async () => {
  const r = await hook("payment.captured", "order_LEGACY1", "pay_LEGACY1");
  assert.equal(r.status, 200);
  const [a] = w.db.rows("payment_anomalies");
  assert.equal(a.kind, "unknown_order");
  assert.equal(a.razorpay_payment_id, "pay_LEGACY1");
  // A retried webhook doesn't duplicate the anomaly (unique per kind+payment).
  await hook("payment.captured", "order_LEGACY1", "pay_LEGACY1");
  assert.equal(w.db.rows("payment_anomalies").length, 1);
});

test("amount mismatch → needs_review + anomaly; reconciliation leaves it for a person", async () => {
  const orderId = await start();
  const pay = w.razorpay.pay(orderId, { amount: 100 });
  const v = await verify(orderId, pay.id);
  assert.equal(v.status, 400);
  assert.equal(w.db.rows("payment_intents")[0].status, "needs_review");
  assert.equal(w.db.rows("payment_anomalies")[0].kind, "amount_mismatch");
  w.db.table("payment_intents")[0].created_at = new Date(Date.now() - 60 * 60_000).toISOString();
  const out = await reconcilePendingPayments();
  assert.equal(out.checked, 0, "needs_review is excluded");
});

test("duplicate on razorpay_order_id (second payment racing the first) links to the existing order", async () => {
  const orderId = await start();
  const first = w.razorpay.pay(orderId);
  const second = w.razorpay.pay(orderId);
  const [a, b] = await Promise.all([verify(orderId, first.id), verify(orderId, second.id)]);
  assert.ok([200, 201].includes(a.status) && [200, 201].includes(b.status), `${a.status}/${b.status}`);
  assert.equal(w.db.rows("orders").length, 1);
  assert.equal(w.db.rows("payment_anomalies").filter((x) => x.kind === "extra_payment").length, 1);
});

test("reconciliation is fair and bounded: rotates by last_checked_at and respects its time budget", async () => {
  // Five abandoned checkouts (no payment) and one captured-but-unconfirmed.
  for (let i = 0; i < 5; i++) await start();
  const captured = await start();
  w.razorpay.pay(captured);
  for (const row of w.db.table("payment_intents")) row.created_at = new Date(Date.now() - 30 * 60_000).toISOString();

  const first = await reconcilePendingPayments(3, 60_000);
  assert.equal(first.checked, 3);
  const second = await reconcilePendingPayments(3, 60_000);
  assert.equal(second.checked, 3, "the next pass takes the ones not yet checked");
  assert.equal(first.confirmed + second.confirmed, 1, "the captured one is reached despite the backlog");

  const budgeted = await reconcilePendingPayments(10, 0);
  assert.equal(budgeted.checked, 0);
  assert.ok(budgeted.skipped > 0);
});

test("concurrent confirmations from all three sources produce one order", async () => {
  const orderId = await start();
  const pay = w.razorpay.pay(orderId);
  const runs = await Promise.allSettled([
    confirmRazorpayPayment({ razorpayOrderId: orderId, razorpayPaymentId: pay.id, source: "verify" }),
    confirmRazorpayPayment({ razorpayOrderId: orderId, razorpayPaymentId: pay.id, source: "webhook" }),
    confirmRazorpayPayment({ razorpayOrderId: orderId, razorpayPaymentId: pay.id, source: "reconcile" }),
  ]);
  assert.ok(runs.every((r) => r.status === "fulfilled"), JSON.stringify(runs.filter((r) => r.status === "rejected")));
  assert.equal(w.db.rows("orders").length, 1);
});
