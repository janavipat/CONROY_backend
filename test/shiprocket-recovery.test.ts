import "./helpers/env-production-defaults.js";
import { test, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { newWorld, startServer, api, CUSTOMER, SHIP_ADDRESS, SHIP_EMAIL, type World } from "./helpers/world.js";
import { blocked, resetNet } from "./helpers/net.js";
import { DelhiveryStub, SHIPROCKET_HOST, requestsTo } from "./helpers/delhiveryStub.js";
import { env } from "../src/config/env.js";
import { runMaintenancePass } from "../src/services/cron.js";

/**
 * SHIPPING_PROVIDER_DEFAULT set to "shiprocket" by mistake, then reverted.
 * Orders placed meanwhile got a shipment row with provider='shiprocket'. They
 * must be identifiable, recoverable to Delhivery only by an explicit admin
 * action, only when no real Shiprocket shipment exists, and never booked with
 * Delhivery automatically.
 *
 * The accidental period is simulated as production would see it: Shiprocket
 * the default, SHIPROCKET_MODE=mock blocked in production, so every Shiprocket
 * attempt is refused before any call. Delhivery is a stub; nothing is real.
 */

const flags = env as unknown as { SHIPPING_PROVIDER_DEFAULT: string; shiprocketMockBlocked: boolean };
const admin = { "x-admin-key": "test-admin-key" };
const CART = [{ productHandle: "linen-ivory", size: "32", quantity: 1 }];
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
afterEach(() => {
  flags.SHIPPING_PROVIDER_DEFAULT = "delhivery";
  flags.shiprocketMockBlocked = false;
});

/** The accidental period: an order placed (COD checkout) while Shiprocket was the default. */
async function orderDuringAccident(): Promise<string> {
  flags.SHIPPING_PROVIDER_DEFAULT = "shiprocket";
  flags.shiprocketMockBlocked = true; // production: mock booking is refused
  const res = await api(server.url, "POST", "/orders", {
    token: w.token(CUSTOMER),
    body: { paymentMethod: "cod", email: SHIP_EMAIL, phone: CUSTOMER, items: CART, shipAddress: SHIP_ADDRESS },
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const id = res.body.data.id as string;
  // Wait until the attempt has finished AND its job has settled (not running).
  const settled = () =>
    w.db.rows("shipments").find((s) => s.order_id === id)?.last_error &&
    ["queued", "dead", "done"].includes(String(w.db.rows("shipment_jobs").find((j) => j.order_id === id && j.kind === "create")?.state));
  for (let i = 0; i < 200 && !settled(); i++) await wait(10);
  assert.ok(settled(), "the accidental Shiprocket attempt finished");
  // Reverted: Delhivery is the default again.
  flags.SHIPPING_PROVIDER_DEFAULT = "delhivery";
  return id;
}

const shipment = (orderId: string) => w.db.rows("shipments").find((s) => s.order_id === orderId)!;
const job = (orderId: string) => w.db.table("shipment_jobs").find((j) => j.order_id === orderId && j.kind === "create");
const noShiprocket = () => {
  // Nothing reaches Shiprocket's network and nothing is written there. The only
  // permitted call is bookShiprocket's read-only idempotency lookup on a retry
  // (GET /v1/external/orders?search=), answered by the in-process mock (mock
  // mode never touches the network); with SHIPROCKET_MODE=off there is no transport at all.
  const other = w.shiprocket.calls.filter((c) => !(c.method === "GET" && c.path === "/v1/external/orders"));
  assert.deepEqual(other, [], "no Shiprocket write or other call");
  assert.deepEqual(requestsTo(SHIPROCKET_HOST), [], "no network traffic to Shiprocket");
  assert.deepEqual(blocked, []);
};
const REASON = "Default was switched to Shiprocket by mistake on 5 Dec; customer is waiting.";
const recover = (orderId: string, body: unknown = { reason: REASON }) =>
  api(server.url, "POST", `/admin/orders/${orderId}/shipment/recover-to-delhivery`, { headers: admin, body });

test("accident: the order is assigned to Shiprocket, refused before any call; after the revert it is never sent to Delhivery automatically", async () => {
  const id = await orderDuringAccident();
  const s = shipment(id);
  assert.equal(s.provider, "shiprocket");
  assert.equal((s.create_response as { code?: string }).code, "BOOKING_DISABLED", "the pre-network refusal is recorded");

  // Every automatic path, after the revert: cron, drain, a re-queued job.
  const j = job(id)!;
  Object.assign(j, { state: "queued", next_run_at: new Date(0).toISOString(), attempts: 0 });
  await runMaintenancePass();
  await api(server.url, "POST", "/admin/shipments/drain", { headers: admin });
  assert.equal(shipment(id).provider, "shiprocket", "the row keeps its courier");
  assert.deepEqual(dl.requests(), [], "never booked with Delhivery automatically");
  noShiprocket();
});

test("accident with SHIPROCKET_MODE=off: no Shiprocket transport at all, still recoverable", async () => {
  const m = env as unknown as { SHIPROCKET_MODE: string };
  const was = m.SHIPROCKET_MODE;
  m.SHIPROCKET_MODE = "off";
  try {
    const id = await orderDuringAccident();
    flags.shiprocketMockBlocked = false; // irrelevant when off
    assert.equal((shipment(id).create_response as { code?: string }).code, "BOOKING_DISABLED");
    Object.assign(job(id)!, { state: "queued", next_run_at: new Date(0).toISOString(), attempts: 0 });
    await runMaintenancePass();
    assert.equal(w.shiprocket.calls.length, 0, "mode off: not even a lookup");
    assert.deepEqual(dl.requests(), []);
    assert.equal((await recover(id)).status, 200);
    assert.equal(shipment(id).provider, "delhivery");
    assert.deepEqual(dl.requests(), [], "recovery books nothing");
    assert.deepEqual(requestsTo(SHIPROCKET_HOST), []);
  } finally {
    m.SHIPROCKET_MODE = was;
  }
});

test("reason is validated by the backend: missing, empty, blank, non-text or too long → 400, nothing changed; a valid reason is stored trimmed", async () => {
  const id = await orderDuringAccident();
  const before = JSON.stringify(shipment(id));
  const jobBefore = JSON.stringify(job(id));
  const noBody = await api(server.url, "POST", `/admin/orders/${id}/shipment/recover-to-delhivery`, { headers: admin });
  assert.equal(noBody.status, 400, `no body: ${JSON.stringify(noBody.body)}`);
  assert.equal(JSON.stringify(shipment(id)), before, "no body: row unchanged");
  const bad: [string, unknown][] = [
    ["missing reason", {}],
    ["null", { reason: null }],
    ["empty", { reason: "" }],
    ["blank", { reason: "   \n\t " }],
    ["not text", { reason: 42 }],
    ["array", { reason: ["moved"] }],
    ["too long", { reason: "x".repeat(501) }],
  ];
  for (const [name, body] of bad) {
    const r = await recover(id, body);
    assert.equal(r.status, 400, `${name}: ${JSON.stringify(r.body)}`);
    assert.match(r.body.error, /reason/i, name);
    assert.equal(JSON.stringify(shipment(id)), before, `${name}: row unchanged`);
  }
  assert.equal(JSON.stringify(job(id)), jobBefore, "the retry job is untouched by refused attempts");

  // Exactly 500 characters is accepted, and surrounding whitespace is trimmed.
  const ok = await recover(id, { reason: `  ${"r".repeat(500)}  ` });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(shipment(id).recovered_reason, "r".repeat(500));
  assert.equal(shipment(id).provider, "delhivery");
  assert.deepEqual(dl.requests(), [], "no courier call");
  noShiprocket();
});

test("a missing reason is refused even for an ineligible order (validated first), and an ineligible order stays 409 with a reason", async () => {
  const o = w.seedOrder();
  w.db.seed("shipments", [{ order_id: o.id, ref_no: o.id, provider: "shiprocket", status: "failed", stage: "order_created", provider_order_id: "7009" }]);
  assert.equal((await recover(o.id as string, {})).status, 400);
  assert.equal((await recover(o.id as string)).status, 409);
  assert.equal(shipment(o.id as string).provider, "shiprocket");
  assert.equal(shipment(o.id as string).recovered_reason ?? null, null);
});

test("identify: the admin list and the order view flag the stranded order as recoverable", async () => {
  const id = await orderDuringAccident();
  const list = await api(server.url, "GET", "/admin/shipping/recovery", { headers: admin });
  assert.equal(list.status, 200);
  assert.equal(list.body.data.defaultProvider, "delhivery");
  assert.deepEqual(list.body.data.items.map((i: any) => [i.orderId, i.eligible]), [[id, true]]);

  const detail = await api(server.url, "GET", `/admin/orders/${id}`, { headers: admin });
  assert.equal(detail.body.data.shipment.provider, "shiprocket");
  assert.equal(detail.body.data.shipment.recovery.eligible, true);
  assert.match(detail.body.data.shipment.recovery.reason, /never sent to Shiprocket/);
  assert.deepEqual(dl.requests(), []);
  noShiprocket();
});

test("recover: explicit admin action moves it to Delhivery and books NOTHING; only the admin's Send to Delhivery books it, once", async () => {
  const id = await orderDuringAccident();
  // A pending automatic retry (as after a transient refusal): the move must retire it.
  Object.assign(job(id)!, { state: "queued", next_run_at: new Date(Date.now() + 3600_000).toISOString() });
  const r = await recover(id);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.match(r.body.message, /Nothing was booked/);
  const s = shipment(id);
  assert.equal(s.provider, "delhivery");
  assert.equal(s.recovered_from, "shiprocket");
  assert.equal(s.recovered_by, "admin");
  assert.ok(s.recovered_at);
  assert.equal(s.recovered_reason, REASON);
  assert.match(String(s.recovered_eligibility_reason), /never sent to Shiprocket/);
  assert.equal(s.waybill ?? null, null);
  const view = (await api(server.url, "GET", `/admin/orders/${id}`, { headers: admin })).body.data.shipment;
  assert.equal(view.recoveredFrom, "shiprocket");
  assert.equal(view.recoveredBy, "admin");
  assert.equal(view.recoveredReason, REASON);
  assert.match(view.recoveredEligibilityReason, /never sent to Shiprocket/);
  assert.equal(view.recoveredAt, s.recovered_at);
  assert.equal(job(id)?.state, "dead", "the automatic retry is retired");
  assert.deepEqual(dl.requests(), [], "the move itself calls no courier");

  // Automatic paths still never book it — even a revived job.
  Object.assign(job(id)!, { state: "queued", next_run_at: new Date(0).toISOString(), attempts: 0 });
  await runMaintenancePass();
  await api(server.url, "POST", "/admin/shipments/drain", { headers: admin });
  assert.deepEqual(dl.requests(), [], "no automatic Delhivery booking after recovery");
  assert.equal(shipment(id).waybill ?? null, null);

  // The admin's explicit booking: exactly one Delhivery create.
  const book = await api(server.url, "POST", `/admin/orders/${id}/shipment`, { headers: admin, body: {} });
  assert.equal(book.status, 200, JSON.stringify(book.body));
  assert.match(String(shipment(id).waybill), /^DLV/);
  const again = await api(server.url, "POST", `/admin/orders/${id}/shipment`, { headers: admin, body: {} });
  assert.equal(again.body.message.startsWith("Already shipped"), true);
  assert.deepEqual(dl.requests().map((q) => q.path), ["/api/cmu/create.json"]);

  // A second recovery is refused: it is a Delhivery shipment now.
  assert.equal((await recover(id)).status, 409);
  noShiprocket();
});

test("never touched: an order with a real Shiprocket order/shipment, an in-flight or possibly-sent attempt, events, or a cancelled order", async () => {
  const cases: [string, Record<string, unknown>, Record<string, unknown>?][] = [
    ["Shiprocket order created", { provider_order_id: "7001", provider_shipment_id: "7101", stage: "order_created" }],
    ["AWB assigned", { waybill: "SR123", provider_order_id: "7002", stage: "awb_assigned" }],
    ["label only", { label_url: "https://x.test/l.pdf", stage: "failed", create_response: { code: "BOOKING_DISABLED" } }],
    ["booking in flight", { stage: "booking", booking_started_at: new Date().toISOString() }],
    ["timeout (may have reached Shiprocket)", { stage: "failed", status: "failed", create_response: { error: "timeout", code: "NETWORK" } }],
    ["Shiprocket replied", { stage: "failed", status: "failed", create_response: { status_code: 422, message: "Invalid" } }],
    ["older failure without a code", { stage: "failed", status: "failed", create_response: { error: "x" } }],
    ["cancelled order", { stage: "failed", create_response: { code: "BOOKING_DISABLED" } }, { status: "cancelled", fulfillment_status: "Cancelled" }],
  ];
  for (const [name, row, orderExtra] of cases) {
    const o = w.seedOrder(orderExtra ?? {});
    w.db.seed("shipments", [{ order_id: o.id, ref_no: o.id, provider: "shiprocket", status: "failed", ...row }]);
    const before = JSON.stringify(shipment(o.id as string));
    const r = await recover(o.id as string);
    assert.equal(r.status, 409, `${name}: ${JSON.stringify(r.body)}`);
    assert.equal(JSON.stringify(shipment(o.id as string)), before, `${name}: row unchanged`);
  }
  // Tracking events from Shiprocket make it ineligible too.
  const o = w.seedOrder();
  const [s] = w.db.seed("shipments", [{ order_id: o.id, ref_no: o.id, provider: "shiprocket", status: "failed", stage: "failed", create_response: { code: "BOOKING_DISABLED" } }]);
  w.db.seed("shipment_events", [{ shipment_id: s.id, waybill: "SRX", status: "NEW", occurred_at: new Date().toISOString(), provider: "shiprocket", payload: {} }]);
  assert.equal((await recover(o.id as string)).status, 409);

  const list = await api(server.url, "GET", "/admin/shipping/recovery", { headers: admin });
  assert.equal(list.body.data.items.length, cases.length + 1);
  assert.equal(list.body.data.items.every((i: any) => i.eligible === false), true);
  assert.deepEqual(dl.requests(), []);
  assert.deepEqual(blocked, []);
});

test("while Shiprocket IS the default, nothing is stranded and the action is refused", async () => {
  const id = await orderDuringAccident();
  flags.SHIPPING_PROVIDER_DEFAULT = "shiprocket";
  assert.equal((await recover(id)).status, 409);
  const list = await api(server.url, "GET", "/admin/shipping/recovery", { headers: admin });
  assert.deepEqual(list.body.data.items, []);
  assert.equal(shipment(id).provider, "shiprocket");
});

test("a running booking attempt blocks the move; Delhivery shipments never show a recovery", async () => {
  const id = await orderDuringAccident();
  Object.assign(job(id)!, { state: "running" });
  assert.equal((await recover(id)).status, 409);
  assert.equal(shipment(id).provider, "shiprocket");

  const d = w.seedOrder();
  w.db.seed("shipments", [{ order_id: d.id, ref_no: d.id, provider: "delhivery", status: "failed", stage: "failed" }]);
  const detail = await api(server.url, "GET", `/admin/orders/${d.id}`, { headers: admin });
  assert.equal(detail.body.data.shipment.recovery, null);
  assert.equal((await recover(d.id as string)).status, 409);
});

test("recovery is admin-only", async () => {
  const id = await orderDuringAccident();
  assert.equal((await api(server.url, "POST", `/admin/orders/${id}/shipment/recover-to-delhivery`)).status, 401);
  assert.equal((await api(server.url, "GET", "/admin/shipping/recovery")).status, 401);
  assert.equal(shipment(id).provider, "shiprocket");
});
