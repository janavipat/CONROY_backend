import "./helpers/env-production-defaults.js";
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { newWorld, startServer, api, CUSTOMER, SHIP_ADDRESS, SHIP_EMAIL, type World } from "./helpers/world.js";
import { blocked, resetNet } from "./helpers/net.js";
import { DelhiveryStub, SHIPROCKET_HOST, requestsTo } from "./helpers/delhiveryStub.js";
import { env } from "../src/config/env.js";
import { inventoryEnforced, reserveOrderStock } from "../src/lib/inventory.js";

/**
 * Stock enforcement is OFF unless INVENTORY_ENFORCEMENT=on. New orders go to
 * Shiprocket (the default) and the automatic step creates the Shiprocket
 * order only (SHIPROCKET_AUTO_BOOKING unset → order). With production's
 * configuration no order is refused, held or flagged for stock, and no order
 * ever writes products.stock — whatever the stock figures say (production
 * has products at 0 that are on sale).
 */

let server: Awaited<ReturnType<typeof startServer>>;
let w: World;
let dl: DelhiveryStub;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const CART = [{ productHandle: "linen-ivory", size: "32", quantity: 1 }];
const product = () => w.db.table("products").find((p) => p.handle === "linen-ivory")!;
const order = (quantity = 1) =>
  api(server.url, "POST", "/orders", {
    token: w.token(CUSTOMER),
    body: { paymentMethod: "cod", email: SHIP_EMAIL, phone: CUSTOMER, items: [{ ...CART[0], quantity }], shipAddress: SHIP_ADDRESS },
  });
/** Waits for the automatic step: the Shiprocket order exists (no AWB yet). */
async function booked(orderId: string) {
  for (let i = 0; i < 150 && !w.db.rows("shipments").find((s) => s.order_id === orderId)?.provider_order_id; i++) await wait(20);
  return w.db.rows("shipments").find((s) => s.order_id === orderId);
}

before(async () => (server = await startServer()));
after(async () => server.close());
beforeEach(() => {
  w = newWorld();
  dl = new DelhiveryStub().install();
  resetNet();
});

test("default: INVENTORY_ENFORCEMENT unset → off", () => {
  assert.equal(env.INVENTORY_ENFORCEMENT, "off");
  assert.equal(inventoryEnforced(), false);
});

test("off: reserveOrderStock makes no database call and reports unmanaged", async () => {
  w.db.missingTables.add("rpc:reserve_order_stock"); // would warn if it were called
  const r = await reserveOrderStock("00000000-0000-0000-0000-000000000000");
  assert.deepEqual(r, { ok: true, unmanaged: true });
});

test("off: COD order for a product at stock 0 is accepted, Shiprocket order created, stock stays 0", async () => {
  product().stock = 0;
  const res = await order();
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const id = res.body.data.id as string;
  const s = await booked(id);
  assert.equal(s?.provider, "shiprocket");
  assert.ok(s?.provider_order_id);
  assert.equal(s?.waybill ?? null, null, "automatic step stops at the Shiprocket order");
  assert.equal(product().stock, 0);
  assert.equal(w.db.rows("orders").find((o) => o.id === id)?.stock_reserved_at ?? null, null);
});

test("off: quantity above the stock figure is accepted; stock is not written", async () => {
  product().stock = 3;
  const res = await order(5);
  assert.equal(res.status, 201, JSON.stringify(res.body));
  await booked(res.body.data.id);
  assert.equal(product().stock, 3);
});

test("off: prepaid at stock 0 — payment starts, order kept, no out_of_stock flag, Shiprocket order created; stock unchanged", async () => {
  product().stock = 0;
  const start = await api(server.url, "POST", "/payments/razorpay/order", {
    token: w.token(CUSTOMER),
    body: { items: CART, email: SHIP_EMAIL, phone: CUSTOMER, shipAddress: SHIP_ADDRESS, fullName: SHIP_ADDRESS.name },
  });
  assert.ok(start.status < 300, JSON.stringify(start.body));
  const rp = start.body.orderId as string;
  const pay = w.razorpay.pay(rp);
  const v = await api(server.url, "POST", "/payments/razorpay/verify", {
    token: w.token(CUSTOMER),
    body: { razorpayOrderId: rp, razorpayPaymentId: pay.id, razorpaySignature: w.razorpay.sign(rp, pay.id), shipAddress: SHIP_ADDRESS, email: SHIP_EMAIL },
  });
  assert.ok(v.status < 300, JSON.stringify(v.body));
  const o = w.db.rows("orders")[0];
  const s = await booked(o.id as string);
  assert.equal(s?.provider, "shiprocket");
  assert.equal(w.db.rows("payment_anomalies").filter((a) => a.kind === "out_of_stock").length, 0);
  assert.equal(product().stock, 0);
});

test("off: cancelling an order gives back nothing (none was reserved); stock unchanged", async () => {
  const res = await order(2);
  assert.equal(res.status, 201);
  const id = res.body.data.id as string;
  await booked(id);
  assert.equal(product().stock, 10);
  const c = await api(server.url, "PATCH", `/orders/${id}/cancel`, { token: w.token(CUSTOMER), body: { reason: "Changed my mind", phone: CUSTOMER } });
  assert.equal(c.status, 200, JSON.stringify(c.body));
  assert.equal(product().stock, 10);
  assert.deepEqual(requestsTo(SHIPROCKET_HOST), [], "Shiprocket is the in-process mock here");
  assert.deepEqual(blocked, []);
  assert.deepEqual(dl.requests(), [], "new orders never reach Delhivery");
});
