import "./helpers/env-delhivery-default-shiprocket-live.js";
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { newWorld, startServer, api, CUSTOMER, SHIP_ADDRESS, SHIP_EMAIL, type World } from "./helpers/world.js";
import { stubHost, json, blocked, resetNet } from "./helpers/net.js";
import { DelhiveryStub, SHIPROCKET_HOST, requestsTo } from "./helpers/delhiveryStub.js";
import { __resetShiprocketTokenForTests } from "../src/lib/shipping/providers/shiprocket/transport.js";
import { createShipmentForOrder } from "../src/services/shipping/createShipment.js";
import { runMaintenancePass } from "../src/services/cron.js";
import { env } from "../src/config/env.js";

/**
 * With SHIPPING_PROVIDER_DEFAULT unset, Shiprocket cannot be contacted by
 * anything automatic or by any order-level admin action on a Delhivery order
 * — even with SHIPROCKET_LIVE_ORDER_CREATE_ENABLED (and every other
 * Shiprocket switch) on. The control at the end proves the stub would see a
 * Shiprocket call if one were made.
 */

let server: Awaited<ReturnType<typeof startServer>>;
let w: World;
let dl: DelhiveryStub;
const admin = { "x-admin-key": "test-admin-key" };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const CART = [{ productHandle: "linen-ivory", size: "32", quantity: 1 }];

function shiprocketStub() {
  stubHost(SHIPROCKET_HOST, (req) => {
    const p = req.url.pathname;
    if (p.endsWith("/auth/login")) return json({ token: "t" });
    if (p.endsWith("/courier/serviceability/")) {
      return json({ data: { available_courier_companies: [{ courier_company_id: 51, courier_name: "Courier", rate: 90, cod: 1, blocked: 0 }], recommended_courier_company_id: 51 } });
    }
    if (p === "/v1/external/orders" && req.method === "GET") return json({ data: [] });
    if (p === "/v1/external/orders/create/adhoc") return json({ order_id: 7001, shipment_id: 7101, status: "NEW", status_code: 1, awb_code: "" });
    return json({ message: `unexpected ${req.method} ${p}` }, 500);
  });
}

before(async () => (server = await startServer()));
after(async () => server.close());
beforeEach(() => {
  w = newWorld();
  dl = new DelhiveryStub().install();
  shiprocketStub();
  resetNet();
  __resetShiprocketTokenForTests();
});

const noShiprocket = () => {
  assert.deepEqual(requestsTo(SHIPROCKET_HOST), [], "no request reached the Shiprocket host");
  assert.deepEqual(blocked, []);
};

test("the environment really has every Shiprocket switch on", () => {
  assert.equal(env.SHIPPING_PROVIDER_DEFAULT, "delhivery");
  assert.equal(env.shiprocketLiveOrderCreateAllowed, true);
  assert.equal(env.shiprocketLiveBookingAllowed, true);
});

test("COD checkout, prepaid verification, cron, tracking, cancel, admin booking: Delhivery only, zero Shiprocket requests", async () => {
  // COD checkout → automatic booking.
  const cod = await api(server.url, "POST", "/orders", { token: w.token(CUSTOMER), body: { paymentMethod: "cod", email: SHIP_EMAIL, phone: CUSTOMER, items: CART, shipAddress: SHIP_ADDRESS } });
  assert.equal(cod.status, 201, JSON.stringify(cod.body));
  const codId = cod.body.data.id as string;
  for (let i = 0; i < 100 && !w.db.rows("shipments").find((s) => s.order_id === codId)?.waybill; i++) await wait(20);
  assert.equal(w.db.rows("shipments").find((s) => s.order_id === codId)?.provider, "delhivery");

  // Prepaid: Razorpay order → payment → verification → automatic booking.
  const start = await api(server.url, "POST", "/payments/razorpay/order", { token: w.token(CUSTOMER), body: { items: CART, email: SHIP_EMAIL, phone: CUSTOMER, shipAddress: SHIP_ADDRESS, fullName: SHIP_ADDRESS.name } });
  assert.ok(start.status < 300, JSON.stringify(start.body));
  const rp = start.body.orderId as string;
  const pay = w.razorpay.pay(rp);
  const verify = await api(server.url, "POST", "/payments/razorpay/verify", {
    token: w.token(CUSTOMER),
    body: { razorpayOrderId: rp, razorpayPaymentId: pay.id, razorpaySignature: w.razorpay.sign(rp, pay.id), shipAddress: SHIP_ADDRESS, email: SHIP_EMAIL },
  });
  assert.ok(verify.status < 300, JSON.stringify(verify.body));
  const paidId = w.db.rows("orders").find((o) => o.id !== codId)!.id as string;
  for (let i = 0; i < 100 && !w.db.rows("shipments").find((s) => s.order_id === paidId)?.waybill; i++) await wait(20);

  // Cron / drain, tracking, admin re-book (idempotent), cancellation.
  await runMaintenancePass();
  await api(server.url, "POST", "/admin/shipments/drain", { headers: admin });
  await api(server.url, "GET", `/admin/orders/${codId}/shipment/track`, { headers: admin });
  await api(server.url, "POST", `/admin/orders/${codId}/shipment`, { headers: admin });
  await api(server.url, "GET", "/admin/shipping/serviceability?pincode=380009&weightG=500", { headers: admin });
  const cancel = await api(server.url, "PATCH", `/orders/${paidId}/cancel`, { token: w.token(), body: { reason: "Changed my mind" } });
  assert.equal(cancel.status, 200, JSON.stringify(cancel.body));

  const rows = w.db.rows("shipments");
  assert.equal(rows.length, 2);
  for (const s of rows) {
    assert.equal(s.provider, "delhivery");
    assert.match(String(s.waybill), /^DLV/);
  }
  const paths = dl.requests().map((q) => `${q.method} ${q.path}`);
  assert.deepEqual(paths.filter((p) => p.endsWith("create.json")).length, 2, "one Delhivery booking per order");
  noShiprocket();
});

test("control: a provider='shiprocket' row is the only way to reach Shiprocket, and the stub sees it", async () => {
  const order = w.seedOrder();
  w.db.seed("shipments", [{ order_id: order.id, ref_no: order.id, provider: "shiprocket", waybill: null, status: "failed", stage: "failed" }]);
  await createShipmentForOrder(order.id as string);
  assert.ok(requestsTo(SHIPROCKET_HOST).length > 0, "the guard above is meaningful");
  assert.deepEqual(dl.requests(), []);
});
