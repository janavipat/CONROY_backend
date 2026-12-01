import "./helpers/env-soft.js";
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { newWorld, startServer, api, SHIP_ADDRESS, SHIP_EMAIL, CUSTOMER, OTHER_CUSTOMER, type World } from "./helpers/world.js";

/**
 * Staged rollout, step 1: backend deployed with CUSTOMER_AUTH_MODE=soft.
 * The CURRENT production frontend (no Authorization header; stores an opaque
 * UUID "token") must keep working for login, account pages and checkout,
 * while the NEW frontend (signed session) is already protected.
 */

let server: Awaited<ReturnType<typeof startServer>>;
let w: World;
before(async () => (server = await startServer()));
after(async () => server.close());
beforeEach(() => (w = newWorld()));

const CART = [{ productHandle: "linen-ivory", size: "32", quantity: 1 }];

test("current frontend: COD checkout without a session still works", async () => {
  const res = await api(server.url, "POST", "/orders", { body: { paymentMethod: "cod", email: SHIP_EMAIL, phone: CUSTOMER, items: CART, shipAddress: SHIP_ADDRESS } });
  assert.equal(res.status, 201);
  assert.equal(w.db.rows("orders")[0].phone, CUSTOMER);
});

test("current frontend: My Orders by phone still works; a legacy opaque token is tolerated", async () => {
  w.seedOrder({ phone: CUSTOMER });
  const res = await api(server.url, "GET", `/orders?phone=${encodeURIComponent(CUSTOMER)}`, { token: crypto.randomUUID() });
  assert.equal(res.status, 200);
  assert.equal(res.body.count, 1);
});

test("current frontend: online payment without contact at payment start — verify supplies the address", async () => {
  const start = await api(server.url, "POST", "/payments/razorpay/order", { body: { items: CART } });
  assert.equal(start.status, 200);
  const pay = w.razorpay.pay(start.body.orderId);
  const v = await api(server.url, "POST", "/payments/razorpay/verify", {
    body: { razorpayOrderId: start.body.orderId, razorpayPaymentId: pay.id, razorpaySignature: w.razorpay.sign(start.body.orderId, pay.id), phone: CUSTOMER, shipAddress: SHIP_ADDRESS },
  });
  assert.equal(v.status, 201);
  const [o] = w.db.rows("orders");
  assert.equal(o.ship_pincode, SHIP_ADDRESS.pincode);
  assert.equal(w.srCreates().length, 1, "shippable immediately");
});

test("new frontend in soft mode: a signed session wins over the phone in the request", async () => {
  w.seedOrder({ phone: CUSTOMER });
  w.seedOrder({ phone: OTHER_CUSTOMER });
  const res = await api(server.url, "GET", `/orders?phone=${encodeURIComponent(OTHER_CUSTOMER)}`, { token: w.token(CUSTOMER) });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.data.map((o: { phone: string }) => o.phone), [CUSTOMER]);
  const theirs = w.db.rows("orders").find((o) => o.phone === OTHER_CUSTOMER)!;
  const one = await api(server.url, "GET", `/orders/${theirs.id}`, { token: w.token(CUSTOMER) });
  assert.equal(one.status, 404, "a signed session never sees another customer's order");
});

test("soft mode rejects a tampered or expired SIGNED session instead of downgrading it", async () => {
  const [v, , sig] = w.token(CUSTOMER).split(".");
  const forged = `${v}.${Buffer.from(JSON.stringify({ phone: OTHER_CUSTOMER, iat: 0, exp: 4e9 })).toString("base64url")}.${sig}`;
  const res = await api(server.url, "GET", "/orders", { token: forged });
  assert.equal(res.status, 401);
});
