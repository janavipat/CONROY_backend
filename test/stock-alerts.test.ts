import "./helpers/env.js";
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { newWorld, startServer, api, SHIP_ADDRESS, SHIP_EMAIL, CUSTOMER, type World } from "./helpers/world.js";
import { writeSettings } from "../src/lib/settings.js";

/**
 * Low-stock alerts on the admin dashboard: one open alert per product while
 * stock < threshold (default 10), kept current, acknowledgeable, resolved on
 * restock, re-opened on a later drop; no duplicates on refresh.
 */

const ADMIN = { "x-admin-key": "test-admin-key" };
let w: World;
let server: Awaited<ReturnType<typeof startServer>>;
before(async () => (server = await startServer()));
after(async () => server.close());
beforeEach(async () => {
  w = newWorld();
  await writeSettings({ "inventory.lowStockThreshold": "10" });
});

const alerts = async () => (await api(server.url, "GET", "/admin/stock-alerts", { headers: ADMIN })).body.data;
const allRows = () => w.db.rows("stock_alerts");
const setStock = (handle: string, stock: number) => api(server.url, "PATCH", `/admin/inventory/${handle}`, { headers: ADMIN, body: { stock } });
const order = (qty: number) =>
  api(server.url, "POST", "/orders", {
    token: w.token(CUSTOMER),
    body: { paymentMethod: "cod", email: SHIP_EMAIL, items: [{ productHandle: "linen-ivory", size: "32", quantity: qty }], shipAddress: SHIP_ADDRESS },
  });

test("an order taking stock below 10 opens ONE alert with name, stock, time; refreshing never duplicates it", async () => {
  // world: linen-ivory 10, twill-navy 10 — both at the threshold, not below.
  assert.equal((await alerts()).alerts.length, 0);
  const res = await order(2);
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const a = await alerts();
  assert.equal(a.threshold, 10);
  assert.equal(a.alerts.length, 1);
  const al = a.alerts[0];
  assert.equal(al.product_handle, "linen-ivory");
  assert.equal(al.product_title, "Men's Ivory Linen");
  assert.equal(al.stock, 8);
  assert.ok(al.created_at);
  await alerts();
  await alerts();
  assert.equal(allRows().length, 1, "no duplicate on refresh");
});

test("further sales update the SAME open alert's stock (no new alert)", async () => {
  await order(2);
  await order(3);
  const a = await alerts();
  assert.equal(a.alerts.length, 1);
  assert.equal(a.alerts[0].stock, 5);
  assert.equal(allRows().length, 1);
});

test("acknowledge: marks it seen, idempotent, alert stays listed until resolved", async () => {
  await order(2);
  const id = (await alerts()).alerts[0].id;
  const ack = await api(server.url, "POST", `/admin/stock-alerts/${id}/acknowledge`, { headers: ADMIN });
  assert.equal(ack.status, 200);
  assert.ok(ack.body.data.acknowledged_at);
  const again = await api(server.url, "POST", `/admin/stock-alerts/${id}/acknowledge`, { headers: ADMIN });
  assert.equal(again.body.data.acknowledged_at, ack.body.data.acknowledged_at);
  assert.equal((await alerts()).alerts[0].acknowledged_at, ack.body.data.acknowledged_at);
});

test("restock resolves it; a later drop opens a NEW alert (history kept)", async () => {
  await order(2); // 8 → alert
  assert.equal((await setStock("linen-ivory", 25)).status, 200);
  assert.equal((await alerts()).alerts.length, 0, "resolved");
  assert.ok(allRows()[0].resolved_at);
  await setStock("linen-ivory", 4);
  const a = await alerts();
  assert.equal(a.alerts.length, 1);
  assert.equal(a.alerts[0].stock, 4);
  assert.equal(allRows().length, 2, "a new alert; the old one kept as resolved history");
});

test("cancellation that restores stock above the threshold resolves the alert", async () => {
  const res = await order(2); // 8 → alert
  assert.equal((await alerts()).alerts.length, 1);
  const c = await api(server.url, "PATCH", `/orders/${res.body.data.id}/cancel`, { token: w.token(CUSTOMER), body: { reason: "Changed my mind", phone: CUSTOMER } });
  assert.equal(c.status, 200, JSON.stringify(c.body));
  assert.equal((await alerts()).alerts.length, 0, "back to 10 = not below the threshold");
});

test("threshold is configurable: raising it alerts more products, lowering it resolves", async () => {
  await setStock("linen-ivory", 6);
  assert.equal((await alerts()).alerts.length, 1);
  const lower = await api(server.url, "PUT", "/admin/stock-alerts/threshold", { headers: ADMIN, body: { threshold: 5 } });
  assert.equal(lower.status, 200);
  assert.equal(lower.body.data.threshold, 5);
  assert.equal(lower.body.data.alerts.length, 0, "6 is not below 5");
  const raise = await api(server.url, "PUT", "/admin/stock-alerts/threshold", { headers: ADMIN, body: { threshold: 20 } });
  assert.deepEqual(raise.body.data.alerts.map((a: { product_handle: string }) => a.product_handle).sort(), ["linen-ivory", "twill-navy"]);
  assert.equal((await api(server.url, "PUT", "/admin/stock-alerts/threshold", { headers: ADMIN, body: { threshold: -1 } })).status, 422);
});

test("alerts are admin-only", async () => {
  assert.equal((await api(server.url, "GET", "/admin/stock-alerts")).status, 401);
  assert.equal((await api(server.url, "PUT", "/admin/stock-alerts/threshold", { body: { threshold: 1 } })).status, 401);
});
