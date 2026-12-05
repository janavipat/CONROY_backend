import "./helpers/env-launch-defaults.js";
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { newWorld, startServer, api, CUSTOMER, SHIP_ADDRESS, SHIP_EMAIL, type World } from "./helpers/world.js";
import { blocked, resetNet } from "./helpers/net.js";
import { DelhiveryStub, SHIPROCKET_HOST, requestsTo } from "./helpers/delhiveryStub.js";
import { env } from "../src/config/env.js";
import { createShipmentForOrder } from "../src/services/shipping/createShipment.js";
import { runMaintenancePass } from "../src/services/cron.js";

/**
 * The release as it is first deployed: NOTHING configured (no
 * SHIPPING_PROVIDER_DEFAULT, SHIPROCKET_*, SHIPPING_PACKAGING) and no product
 * weights. New orders keep shipping with Delhivery exactly as before;
 * Shiprocket is never contacted; stock is never written; existing Delhivery
 * shipments keep tracking, webhook and cancellation.
 *
 * "Un-migrated" tests emulate production's database as it is today, WITHOUT
 * the release's migrations — the exact tables and columns found missing by a
 * read-only probe of production on 2026-12-05. They show what works before
 * the migrations and what does not: online payment fails closed (by design)
 * until payments-hardening.sql has run — so the migrations
 * (supabase/launch/2026-12-05-dual-courier-migrations.sql) must run BEFORE
 * this backend is deployed.
 */

const MISSING_TABLES = ["payment_intents", "payment_anomalies", "courier_webhook_log", "stock_alerts", "whatsapp_message_status", "whatsapp_notifications",
  "rpc:reserve_order_stock", "rpc:release_order_stock", "rpc:cancel_order"];
const MISSING_COLUMNS: Record<string, string[]> = {
  orders: ["checkout_key", "stock_reserved_at", "stock_restored_at"],
  shipments: ["provider_order_id", "provider_shipment_id", "courier_name", "courier_id", "tracking_url", "stage", "last_error", "pickup_scheduled_at",
    "booking_started_at", "cancel_requested_at", "cancelled_at", "manifest_url", "package_length_cm", "package_breadth_cm", "package_height_cm",
    "package_box", "shipping_charge", "pickup_status", "pickup_token", "last_tracking_at", "last_tracking_status", "provider_order_created_at",
    "recovered_from", "recovered_at", "recovered_by", "recovered_reason", "recovered_eligibility_reason"],
  shipment_events: ["provider", "status_code"],
  order_items: ["sku", "hsn"],
};

let server: Awaited<ReturnType<typeof startServer>>;
let w: World;
let dl: DelhiveryStub;
const admin = { "x-admin-key": "test-admin-key" };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const CART = [{ productHandle: "linen-ivory", size: "32", quantity: 1 }];
const shipment = (orderId: string) => w.db.rows("shipments").find((s) => s.order_id === orderId);
async function until(fn: () => unknown, label: string) {
  for (let i = 0; i < 200; i++) {
    if (fn()) return;
    await wait(20);
  }
  assert.fail(`timed out waiting for: ${label}`);
}
const stockSnapshot = () => w.db.table("products").map((p) => `${p.handle}:${p.stock}`).join(",");

before(async () => (server = await startServer()));
after(async () => server.close());
/** Production's database as it is today (release migrations not run). */
function unmigrated() {
  for (const t of MISSING_TABLES) w.db.missingTables.add(t);
  for (const [t, cols] of Object.entries(MISSING_COLUMNS)) w.db.missingColumns.set(t, new Set(cols));
}

beforeEach(() => {
  w = newWorld();
  for (const p of w.db.table("products")) p.weight_g = null; // production: no weights recorded
  dl = new DelhiveryStub().install();
  resetNet();
});

test("launch configuration: Delhivery for new shipments, Shiprocket dormant, stock not enforced", () => {
  assert.equal(env.SHIPPING_PROVIDER_DEFAULT, "delhivery");
  assert.equal(env.INVENTORY_ENFORCEMENT, "off");
});

for (const schema of ["migrated", "un-migrated"] as const) test(`COD checkout (${schema} schema): order saved, booked with Delhivery (650 g rule), Shiprocket never contacted, stock unchanged`, async () => {
  if (schema === "un-migrated") unmigrated();
  const stock = stockSnapshot();
  const res = await api(server.url, "POST", "/orders", {
    token: w.token(CUSTOMER),
    body: { paymentMethod: "cod", email: SHIP_EMAIL, phone: CUSTOMER, items: CART, shipAddress: SHIP_ADDRESS },
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const id = res.body.data.id as string;
  await until(() => shipment(id)?.waybill, "Delhivery waybill");
  const s = shipment(id)!;
  assert.equal(s.provider, "delhivery");
  assert.match(String(s.waybill), /^DLV/);
  assert.deepEqual(dl.requests().map((r) => r.path), ["/api/cmu/create.json"]);
  assert.equal(w.shiprocket.calls.length, 0);
  assert.deepEqual(requestsTo(SHIPROCKET_HOST), []);
  assert.equal(stockSnapshot(), stock);
  assert.deepEqual(blocked, []);
});

test("prepaid (migrated schema): nothing booked before verification; after it, booked once with Delhivery", async () => {
  const start = await api(server.url, "POST", "/payments/razorpay/order", {
    token: w.token(CUSTOMER),
    body: { items: CART, email: SHIP_EMAIL, phone: CUSTOMER, shipAddress: SHIP_ADDRESS, fullName: SHIP_ADDRESS.name },
  });
  assert.ok(start.status < 300, JSON.stringify(start.body));
  await wait(100);
  assert.deepEqual(dl.requests(), [], "nothing booked for an unpaid checkout");

  const rp = start.body.orderId as string;
  const pay = w.razorpay.pay(rp);
  const v = await api(server.url, "POST", "/payments/razorpay/verify", {
    token: w.token(CUSTOMER),
    body: { razorpayOrderId: rp, razorpayPaymentId: pay.id, razorpaySignature: w.razorpay.sign(rp, pay.id), shipAddress: SHIP_ADDRESS, email: SHIP_EMAIL },
  });
  assert.ok(v.status < 300, JSON.stringify(v.body));
  const o = w.db.rows("orders")[0];
  assert.equal(o.status, "paid");
  await until(() => shipment(o.id as string)?.waybill, "Delhivery waybill after verification");
  assert.equal(shipment(o.id as string)!.provider, "delhivery");
  assert.equal(dl.requests().filter((r) => r.path === "/api/cmu/create.json").length, 1);
  assert.equal(w.shiprocket.calls.length, 0);
});

test("prepaid (un-migrated schema): fails closed — clear 503, no order, nothing booked. The migrations must run before this deploy.", async () => {
  unmigrated();
  const start = await api(server.url, "POST", "/payments/razorpay/order", {
    token: w.token(CUSTOMER),
    body: { items: CART, email: SHIP_EMAIL, phone: CUSTOMER, shipAddress: SHIP_ADDRESS, fullName: SHIP_ADDRESS.name },
  });
  assert.equal(start.status, 503, JSON.stringify(start.body));
  assert.match(start.body.error, /Online payment is temporarily unavailable/);
  assert.equal(w.db.rows("orders").length, 0);
  assert.deepEqual(dl.requests(), []);
});

test("admin on the un-migrated schema: orders list and detail load; Shiprocket-only actions refuse with a reason", async () => {
  unmigrated();
  const order = w.seedOrder({ fulfillment_status: "Manifested" });
  w.db.seed("shipments", [{ order_id: order.id, ref_no: order.id, provider: "delhivery", waybill: "DLV0000901", status: "Manifested", create_response: { success: true } }]);
  const plain = w.seedOrder();
  const list = await api(server.url, "GET", "/admin/orders", { headers: admin });
  assert.equal(list.status, 200, JSON.stringify(list.body));
  const detail = await api(server.url, "GET", `/admin/orders/${order.id}`, { headers: admin });
  assert.equal(detail.status, 200, JSON.stringify(detail.body));
  assert.equal(detail.body.data.shipment.provider, "delhivery");
  assert.equal(detail.body.data.defaultProvider, "delhivery");
  const quotes = await api(server.url, "GET", `/admin/orders/${plain.id}/shipment/couriers`, { headers: admin });
  assert.equal(quotes.status, 422);
  assert.equal(w.shiprocket.calls.length, 0);
});

test("existing Delhivery shipment on the un-migrated schema: tracking, webhook and admin cancel go to Delhivery", async () => {
  unmigrated();
  const toCancel = w.seedOrder({ fulfillment_status: "Manifested", status: "cod_pending" });
  w.db.seed("shipments", [{ order_id: toCancel.id, ref_no: toCancel.id, provider: "delhivery", waybill: "DLV0000904", status: "Manifested", create_response: { success: true } }]);
  const order = w.seedOrder({ fulfillment_status: "Manifested", status: "cod_pending" });
  w.db.seed("shipments", [{ order_id: order.id, ref_no: order.id, provider: "delhivery", waybill: "DLV0000902", status: "Manifested", create_response: { success: true } }]);
  const track = await api(server.url, "GET", `/admin/orders/${order.id}/shipment/track`, { headers: admin });
  assert.equal(track.status, 200, JSON.stringify(track.body));
  assert.equal(track.body.data.provider, "delhivery");

  const hook = await api(server.url, "POST", "/webhooks/delhivery/dl-hook-token", {
    body: { AWB: "DLV0000902", Status: "In Transit", StatusType: "UD", StatusDateTime: "2026-12-05T10:00:00.000Z" },
  });
  assert.equal(hook.status, 200, JSON.stringify(hook.body));

  assert.equal(hook.body.applied, true, "applied to the Delhivery shipment");
  assert.notEqual(w.db.rows("orders").find((o) => o.id === order.id)?.fulfillment_status, "Manifested", "status moved on");

  const cancel = await api(server.url, "POST", `/admin/orders/${toCancel.id}/cancel`, { headers: admin, body: { reason: "Customer asked" } });
  assert.equal(cancel.status, 200, JSON.stringify(cancel.body));
  assert.equal(w.db.rows("orders").find((o) => o.id === toCancel.id)?.status, "cancelled");
  assert.ok(dl.requests().some((r) => r.path === "/api/p/edit"), "cancelled at Delhivery");
  assert.equal(w.shiprocket.calls.length, 0);
});

test("customer on the un-migrated schema: order history and detail load with the Delhivery tracking link", async () => {
  unmigrated();
  const order = w.seedOrder({ fulfillment_status: "Manifested" });
  w.db.seed("shipments", [{ order_id: order.id, ref_no: order.id, provider: "delhivery", waybill: "DLV0000903", status: "Manifested" }]);
  const list = await api(server.url, "GET", `/orders?phone=${encodeURIComponent(CUSTOMER)}`, { token: w.token() });
  assert.equal(list.status, 200, JSON.stringify(list.body));
  const detail = await api(server.url, "GET", `/orders/${order.id}`, { token: w.token() });
  assert.equal(detail.status, 200, JSON.stringify(detail.body));
  assert.equal(detail.body.data.shipment?.trackingUrl, "https://www.delhivery.com/track/package/DLV0000903");
});

test("cron on the un-migrated schema: runs without re-booking dead jobs or touching existing shipments", async () => {
  unmigrated();
  const order = w.seedOrder();
  w.db.seed("shipments", [{ order_id: order.id, ref_no: order.id, provider: "delhivery", waybill: null, status: "failed" }]);
  w.db.seed("shipment_jobs", [{ order_id: order.id, kind: "create", state: "dead", attempts: 1, next_run_at: new Date(0).toISOString() }]);
  const before = JSON.stringify(w.db.rows("shipments"));
  await runMaintenancePass();
  const cron = await api(server.url, "GET", "/jobs/shipment/run", { headers: { Authorization: "Bearer cron-test" } });
  assert.equal(cron.status, 200, JSON.stringify(cron.body));
  assert.equal(JSON.stringify(w.db.rows("shipments")), before, "existing shipments untouched");
  assert.deepEqual(dl.requests(), [], "a dead job is never re-booked automatically");
  assert.equal(w.shiprocket.calls.length, 0);
});

test("a failed Delhivery attempt retried by the admin stays with Delhivery (un-migrated schema)", async () => {
  unmigrated();
  const order = w.seedOrder();
  w.db.seed("shipments", [{ order_id: order.id, ref_no: order.id, provider: "delhivery", waybill: null, status: "failed" }]);
  const r = await createShipmentForOrder(order.id as string, { trigger: "admin" });
  assert.equal(r.ok, true, r.message);
  assert.equal(shipment(order.id as string)!.provider, "delhivery");
  assert.equal(w.shiprocket.calls.length, 0);
});
