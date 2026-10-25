import "./helpers/env.js";
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { newWorld, startServer, api, CUSTOMER, OTHER_CUSTOMER, type World } from "./helpers/world.js";
import { issueCustomerSession, verifyCustomerSession } from "../src/lib/customerSession.js";

/**
 * Order privacy: orders, returns and addresses are only reachable with a
 * signed session, and only for the session's own phone number.
 */

let server: Awaited<ReturnType<typeof startServer>>;
let w: World;
before(async () => (server = await startServer()));
after(async () => server.close());
beforeEach(() => (w = newWorld()));

test("GET /orders without a session → 401", async () => {
  w.seedOrder();
  const res = await api(server.url, "GET", `/orders?phone=${encodeURIComponent(CUSTOMER)}`);
  assert.equal(res.status, 401);
});

test("GET /orders returns only the session's orders, whatever ?phone= says", async () => {
  w.seedOrder({ phone: CUSTOMER });
  w.seedOrder({ phone: OTHER_CUSTOMER });
  const res = await api(server.url, "GET", `/orders?phone=${encodeURIComponent(OTHER_CUSTOMER)}`, { token: w.token(CUSTOMER) });
  assert.equal(res.status, 200);
  assert.equal(res.body.count, 1);
  assert.equal(res.body.data[0].phone, CUSTOMER);
});

test("GET /orders/:id of someone else's order → 404", async () => {
  const theirs = w.seedOrder({ phone: OTHER_CUSTOMER });
  const res = await api(server.url, "GET", `/orders/${theirs.id}`, { token: w.token(CUSTOMER) });
  assert.equal(res.status, 404);
  const mine = await api(server.url, "GET", `/orders/${theirs.id}`, { token: w.token(OTHER_CUSTOMER) });
  assert.equal(mine.status, 200);
});

test("cancelling someone else's order is refused even with their phone in the body", async () => {
  const theirs = w.seedOrder({ phone: OTHER_CUSTOMER });
  const res = await api(server.url, "PATCH", `/orders/${theirs.id}/cancel`, {
    token: w.token(CUSTOMER),
    body: { reason: "x", phone: OTHER_CUSTOMER },
  });
  assert.equal(res.status, 403);
  assert.equal(w.db.rows("orders")[0].fulfillment_status, "Pending");
});

test("returns for someone else's order → 404", async () => {
  const theirs = w.seedOrder({ phone: OTHER_CUSTOMER, fulfillment_status: "Delivered" });
  const res = await api(server.url, "POST", "/returns", {
    token: w.token(CUSTOMER),
    body: { orderId: theirs.id, reason: "Too big", items: [{ productHandle: "linen-ivory", size: "32", quantity: 1 }] },
  });
  assert.equal(res.status, 404);
});

test("tampered, expired and legacy (random UUID) tokens are rejected", async () => {
  const good = w.token(CUSTOMER);
  const [v, body, sig] = good.split(".");
  const forgedBody = Buffer.from(JSON.stringify({ phone: OTHER_CUSTOMER, iat: 0, exp: 4_000_000_000 })).toString("base64url");
  for (const token of [`${v}.${forgedBody}.${sig}`, crypto.randomUUID(), issueCustomerSession(CUSTOMER, Date.now() - 400 * 86_400_000)]) {
    const res = await api(server.url, "GET", "/orders", { token });
    assert.equal(res.status, 401, token.slice(0, 12));
  }
  assert.equal(verifyCustomerSession(`${v}.${body}.${sig}`)?.phone, CUSTOMER);
});

test("OTP verification issues a signed session that /auth/me accepts", async () => {
  // OTP_MOCK=true in tests: code OTP_TEST_CODE is accepted.
  w.db.seed("users", [{ phone: CUSTOMER, full_name: "Asha Patel" }]);
  const res = await api(server.url, "POST", "/auth/phone/verify", { body: { phone: "9876543210", code: "000000", mode: "signin" } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const token = res.body.data.session.access_token as string;
  assert.ok(verifyCustomerSession(token));
  const me = await api(server.url, "GET", "/auth/me", { token });
  assert.equal(me.status, 200);
  assert.equal(me.body.data.phone, CUSTOMER);
});
