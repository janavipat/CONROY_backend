import "./helpers/env-production-defaults.js";
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { newWorld, startServer, api, CUSTOMER, type World } from "./helpers/world.js";
import { blocked, resetNet } from "./helpers/net.js";
import { DelhiveryStub, SHIPROCKET_HOST, requestsTo, type Reply } from "./helpers/delhiveryStub.js";
import { createShipmentForOrder } from "../src/services/shipping/createShipment.js";
import { runMaintenancePass } from "../src/services/cron.js";

/**
 * Stage 2 behaviour (accepted, D1): a customer cancels a COD order while its
 * Delhivery booking is in flight. End to end through the real cancel endpoint:
 *  - the cancellation is accepted and stays recorded (order Cancelled);
 *  - Delhivery's waybill is kept and the shipment flagged for a MANUAL cancel
 *    in the Delhivery panel — visible in the admin order view;
 *  - exactly ONE Delhivery API call in total (the create): no automatic
 *    cancel, no second booking, from any later path (re-cancel, admin cancel,
 *    drain, cron, admin "Send to Delhivery").
 */

const admin = { "x-admin-key": "test-admin-key" };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

let server: Awaited<ReturnType<typeof startServer>>;
let w: World;
let dl: DelhiveryStub;

before(async () => (server = await startServer()));
after(async () => server.close());
beforeEach(() => {
  w = newWorld();
  dl = new DelhiveryStub().install();
  resetNet();
});

test("cancel while the Delhivery booking is in flight: cancellation recorded, manual-cancel flag shown, one Delhivery call only", async () => {
  const o = w.seedOrder({ status: "cod_pending" });
  const id = o.id as string;

  // Hold Delhivery's reply until the customer has cancelled.
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let reached!: () => void;
  const atDelhivery = new Promise<void>((r) => (reached = r));
  const book = dl.create;
  dl.create = (async (req: Parameters<Reply>[0]) => {
    reached();
    await gate;
    return book(req);
  }) as unknown as Reply;

  const booking = createShipmentForOrder(id, { trigger: "admin" });
  await atDelhivery;
  assert.equal(w.db.rows("shipments").find((s) => s.order_id === id)?.stage, "booking", "booking is in flight");

  // The customer cancels through the real endpoint.
  const cancel = await api(server.url, "PATCH", `/orders/${id}/cancel`, {
    token: w.token(CUSTOMER),
    body: { reason: "Changed my mind", phone: CUSTOMER },
  });
  assert.equal(cancel.status, 200, JSON.stringify(cancel.body));
  const mid = w.db.rows("shipments").find((s) => s.order_id === id)!;
  assert.ok(mid.cancel_requested_at, "the cancellation is recorded on the in-flight shipment");
  assert.equal(dl.requests().filter((q) => q.path === "/api/p/edit").length, 0, "no cancel call while the booking is in flight");

  release();
  const r = await booking;
  await wait(30);

  // The cancellation stands; the live waybill is kept and flagged.
  assert.equal(r.ok, false);
  assert.match(r.message, /cancel it in the Delhivery panel/);
  const order = w.db.rows("orders").find((x) => x.id === id)!;
  assert.equal(order.status, "cancelled");
  assert.equal(order.fulfillment_status, "Cancelled", "never overwritten to Manifested");
  const row = w.db.rows("shipments").find((s) => s.order_id === id)!;
  assert.match(String(row.waybill), /^DLV/);
  assert.equal(row.stage, "cancel_failed");
  assert.deepEqual(w.db.rows("whatsapp_notifications").filter((n) => n.event === "order_shipped"), [], "no 'shipped' message");

  // Visible in the admin panel's order data.
  const detail = await api(server.url, "GET", `/admin/orders/${id}`, { headers: admin });
  assert.equal(detail.status, 200);
  assert.equal(detail.body.data.shipment.manualCancelRequired, true);
  assert.equal(detail.body.data.shipment.awb, row.waybill);
  assert.match(String(detail.body.data.shipment.lastError ?? detail.body.data.shipment.error ?? JSON.stringify(detail.body.data.shipment)), /cancel it in the Delhivery panel/);
  const list = await api(server.url, "GET", "/admin/orders", { headers: admin });
  const listed = (list.body.data.items ?? list.body.data).find((x: any) => x.id === id);
  assert.equal(listed.shipment.manualCancelRequired, true, "flag present in the orders list too");

  // Every later path: no duplicate cancel, no second booking.
  const again = await api(server.url, "PATCH", `/orders/${id}/cancel`, {
    token: w.token(CUSTOMER),
    body: { reason: "again", phone: CUSTOMER },
  });
  assert.equal(again.status, 409, "already cancelled");
  assert.equal((await api(server.url, "POST", `/admin/orders/${id}/cancel`, { headers: admin, body: { reason: "admin" } })).status, 409);
  assert.equal((await api(server.url, "POST", "/admin/shipments/drain", { headers: admin })).status, 200);
  await runMaintenancePass();
  assert.equal((await api(server.url, "GET", "/jobs/shipment/run", { headers: { Authorization: "Bearer cron-test" } })).status, 200);
  const send = await api(server.url, "POST", `/admin/orders/${id}/shipment`, { headers: admin, body: {} });
  assert.equal(send.status, 422, "admin 'Send to Delhivery' is refused for the cancelled order");
  await wait(30);

  assert.deepEqual(
    dl.requests().map((q) => `${q.method} ${q.path}`),
    ["POST /api/cmu/create.json"],
    "exactly one Delhivery call in total: the original create",
  );
  const final = w.db.rows("shipments").filter((s) => s.order_id === id);
  assert.equal(final.length, 1);
  assert.equal(final[0].waybill, row.waybill, "the same waybill, never re-booked");
  assert.equal(w.db.rows("orders").find((x) => x.id === id)!.fulfillment_status, "Cancelled");
  assert.equal(w.shiprocket.calls.length, 0);
  assert.deepEqual(requestsTo(SHIPROCKET_HOST), []);
  assert.deepEqual(blocked, []);
});

test("a normal booking (no cancel) shows no manual-cancel flag", async () => {
  const o = w.seedOrder({ status: "cod_pending" });
  const r = await createShipmentForOrder(o.id as string, { trigger: "admin" });
  assert.equal(r.ok, true);
  const detail = await api(server.url, "GET", `/admin/orders/${o.id}`, { headers: admin });
  assert.equal(detail.body.data.shipment.manualCancelRequired, false);
  assert.equal(detail.body.data.shipment.recovery, null);
  assert.deepEqual(dl.requests().map((q) => q.path), ["/api/cmu/create.json"]);
});
