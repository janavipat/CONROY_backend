import "./helpers/env-delhivery-default.js";
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import type { Request, Response } from "express";
import { newWorld, startServer, api, CUSTOMER, SHIP_ADDRESS, SHIP_EMAIL, type World } from "./helpers/world.js";
import { blocked, resetNet } from "./helpers/net.js";
import { DelhiveryStub, SHIPROCKET_HOST, createPayload, requestsTo, type CapturedRequest } from "./helpers/delhiveryStub.js";
import { env } from "../src/config/env.js";

// ── This branch ───────────────────────────────────────────────────────────────
import { createShipmentForOrder } from "../src/services/shipping/createShipment.js";
import { stopShipmentsForOrder } from "../src/lib/shipping/stopShipments.js";
import { pollActiveShipments } from "../src/services/shipping/poll.js";
import { runMaintenancePass } from "../src/services/cron.js";

// ── Production (origin/main 312e740), verbatim — see the header below ─────────
import { createShipmentForOrder as mainCreateShipment } from "./fixtures/delhivery-main/src/services/shipping/createShipment.js";
import { enqueueCreateShipmentJob as mainEnqueue, fireShipmentJobNow as mainFire } from "./fixtures/delhivery-main/src/services/shipping/jobs.js";
import { stopShipmentsForOrder as mainStopShipments } from "./fixtures/delhivery-main/src/lib/shipping/stopShipments.js";
import { delhiveryWebhook as mainDelhiveryWebhook } from "./fixtures/delhivery-main/src/controllers/webhooks.controller.js";
import { trackShipmentForOrder as mainTrackShipment } from "./fixtures/delhivery-main/src/controllers/shipping.controller.js";

/**
 * GOLDEN EQUIVALENCE: with SHIPPING_PROVIDER_DEFAULT unset, Delhivery behaves
 * exactly as production.
 *
 * How the expectations are built: production's own code is RUN, not
 * re-described. test/fixtures/delhivery-main/src/** holds origin/main's files
 * copied verbatim with `git show origin/main:<path>` (provider.ts, the seven
 * providers/delhivery/*.ts, stopShipments.ts, services/shipping/{createShipment,
 * applyScan,jobs}.ts and controllers/{webhooks,shipping}.controller.ts); the
 * first test re-verifies that against git. The only non-production files
 * there are five tiny "SHIM" re-exports (env, database client, ApiError,
 * ShipAddress type, and the notification recorder plus production's own
 * eventForFulfillmentStatus), so both versions run against the same
 * in-memory database and the same stubbed Delhivery host.
 *
 * Each scenario is run twice on identically seeded worlds (fixed order and
 * shipment ids) — once through this branch, once through production's code —
 * and the EXACT HTTP requests Delhivery receives (method, path, sorted query,
 * Content-Type, Authorization, raw body) are compared, together with the
 * outcome and the database fields production writes. Some scenarios also pin
 * literal payloads, so a change in BOTH copies would still be caught.
 */

const FIXTURE_ROOT = "test/fixtures/delhivery-main";
const VERBATIM = [
  "src/lib/shipping/provider.ts",
  "src/lib/shipping/providers/delhivery/client.ts",
  "src/lib/shipping/providers/delhivery/errors.ts",
  "src/lib/shipping/providers/delhivery/index.ts",
  "src/lib/shipping/providers/delhivery/labels.ts",
  "src/lib/shipping/providers/delhivery/manifest.ts",
  "src/lib/shipping/providers/delhivery/status-map.ts",
  "src/lib/shipping/providers/delhivery/tracking.ts",
  "src/lib/shipping/stopShipments.ts",
  "src/services/shipping/createShipment.ts",
  "src/services/shipping/applyScan.ts",
  "src/services/shipping/jobs.ts",
  "src/controllers/webhooks.controller.ts",
  "src/controllers/shipping.controller.ts",
];
/** Production files this branch ships unchanged, except the import line noted. */
const SHIPPED_UNCHANGED: Record<string, string | null> = {
  "src/lib/shipping/providers/delhivery/client.ts": null,
  "src/lib/shipping/providers/delhivery/errors.ts": null,
  "src/lib/shipping/providers/delhivery/status-map.ts": null,
  "src/lib/shipping/providers/delhivery/tracking.ts": null,
  "src/lib/shipping/providers/delhivery/labels.ts": 'import type { LabelInput, LabelResult } from "../../provider.js";',
  "src/lib/shipping/providers/delhivery/manifest.ts": '} from "../../provider.js";',
};

const ORDER_ID = "0b8e1c52-5d0f-4b8a-9f43-7f2b5c1d0a01";
const SHIPMENT_ID = "5e1f9b7a-2c34-4d56-8e78-90ab12cd34ef";
const admin = { "x-admin-key": "test-admin-key" };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const settle = () => wait(30); // let `void notifyOrderEvent(...)` land

let server: Awaited<ReturnType<typeof startServer>>;
let w: World;
let dl: DelhiveryStub;
before(async () => (server = await startServer()));
after(async () => server.close());
beforeEach(() => fresh());

function fresh(): void {
  w = newWorld();
  w.db.seed("products", [
    { handle: "linen-sage", title: "Men's Sage Linen", fit: "Straight fit", price: 1899, currency: "INR", sizes: ["32"], stock: 10, weight_g: null, sku: null, is_shippable: true },
  ]);
  dl = new DelhiveryStub().install();
}

/** Production before the dual-courier release went live (fixtures were copied from it). */
const PRE_RELEASE_PRODUCTION = "312e740";

function gitShow(path: string): string | null {
  try {
    return execFileSync("git", ["show", `${PRE_RELEASE_PRODUCTION}:${path}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).replace(/\r\n/g, "\n");
  } catch {
    return null;
  }
}
const read = (p: string) => fs.readFileSync(p, "utf8").replace(/\r\n/g, "\n");

function noShiprocket(): void {
  assert.equal(w.shiprocket.calls.length, 0, "the (mock) Shiprocket API was never called");
  assert.deepEqual(requestsTo(SHIPROCKET_HOST), [], "no request reached the Shiprocket host");
  assert.deepEqual(blocked, [], "no request to any un-stubbed host");
}

function pick(row: Record<string, unknown>, keys: string[]): Record<string, unknown> {
  return Object.fromEntries(keys.map((k) => [k, row[k] ?? null]));
}

/** The database state production's Delhivery code reads or writes. */
function snapshot(): Record<string, unknown> {
  return {
    shipments: w.db.rows("shipments").map((s) => pick(s, ["order_id", "ref_no", "waybill", "status", "declared_g", "create_response", "label_url"])),
    orders: w.db.rows("orders").map((o) => pick(o, ["id", "status", "fulfillment_status"])),
    // A scan without StatusDateTime is stamped "now" by production's
    // normalizeStatus: masked, as two runs can't share a clock.
    events: w.db
      .rows("shipment_events")
      .map((e) => pick(e, ["shipment_id", "waybill", "status", "status_type", "location", "remark", "occurred_at", "payload"]))
      .map((e) => (String(e.occurred_at).endsWith("T10:00:00.000Z") ? e : { ...e, occurred_at: "<now>" })),
    notifications: w.db.rows("whatsapp_notifications").map((n) => pick(n, ["order_id", "event", "status", "preview"])),
    jobs: w.db.rows("shipment_jobs").map((j) => pick(j, ["order_id", "kind", "state", "attempts", "last_error"])),
  };
}

interface Run<T> {
  result: T;
  requests: CapturedRequest[];
  db: Record<string, unknown>;
}

/**
 * Runs the same scenario through this branch and through production's code,
 * each on a freshly seeded world, and returns both.
 */
async function twin<T>(
  seed: () => void,
  configure: (stub: DelhiveryStub) => void,
  branch: () => Promise<T>,
  main: () => Promise<T>,
): Promise<{ branch: Run<T>; main: Run<T> }> {
  const runOne = async (run: () => Promise<T>): Promise<Run<T>> => {
    fresh();
    seed();
    configure(dl);
    resetNet();
    const result = await run();
    await settle();
    return { result, requests: dl.requests(), db: snapshot() };
  };
  const b = await runOne(branch);
  noShiprocket();
  const m = await runOne(main);
  return { branch: b, main: m };
}

function seedOrder(o: Record<string, unknown> = {}, items?: Record<string, unknown>[]) {
  return w.seedOrder({ id: ORDER_ID, ...o }, items);
}
const PREPAID = { status: "paid", razorpay_payment_id: "pay_TEST_EQUIV" };

function seedBooked(o: Record<string, unknown> = {}, s: Record<string, unknown> = {}) {
  const order = seedOrder({ fulfillment_status: "Manifested", ...o });
  w.db.seed("shipments", [
    { id: SHIPMENT_ID, order_id: order.id, ref_no: order.id, provider: "delhivery", waybill: "DLV0000042", status: "Manifested", declared_g: 450, create_response: { success: true, packages: [{ waybill: "DLV0000042" }] }, ...s },
  ]);
  return order;
}

/** A minimal express Response stand-in for calling production's controllers. */
function fakeRes() {
  const r = {
    statusCode: 200,
    body: undefined as unknown,
    ended: false,
    status(code: number) {
      r.statusCode = code;
      return r;
    },
    json(body: unknown) {
      r.body = body;
      r.ended = true;
      return r;
    },
    end() {
      r.ended = true;
      return r;
    },
  };
  return r;
}
const asReq = (x: unknown) => x as Request;
const asRes = (x: ReturnType<typeof fakeRes>) => x as unknown as Response;

/* ─────────────────────────── provenance ─────────────────────────── */

test("fixtures are production's code verbatim; Delhivery API files ship unchanged on this branch", (t) => {
  if (gitShow("src/lib/shipping/provider.ts") === null) {
    t.skip("git / origin/main not available here — provenance not re-checked");
    return;
  }
  for (const p of VERBATIM) {
    assert.equal(read(`${FIXTURE_ROOT}/${p}`), gitShow(p), `${FIXTURE_ROOT}/${p} must equal ${PRE_RELEASE_PRODUCTION}:${p}`);
  }
  for (const [p, importLine] of Object.entries(SHIPPED_UNCHANGED)) {
    const prod = gitShow(p)!;
    const expected = importLine ? prod.replace(importLine, importLine.replace('"../../provider.js"', '"./types.js"')) : prod;
    assert.equal(read(p), expected, `${p}: production's file, only its type import points at ./types.js`);
  }
});

/* ─────────────────────────── booking ─────────────────────────── */

test("default unset → Delhivery is the courier for new shipments", () => {
  assert.equal(env.SHIPPING_PROVIDER_DEFAULT, "delhivery");
  // Shiprocket keeps every safety default.
  assert.equal(env.SHIPROCKET_MODE, "mock");
  assert.equal(env.SHIPROCKET_LIVE_ORDER_CREATE_ENABLED, "false");
  assert.equal(env.SHIPROCKET_LIVE_BOOKING_ENABLED, "false");
});

test("prepaid, one item with a weight: identical Delhivery request, row, order and message", async () => {
  const r = await twin(
    () => seedOrder(PREPAID),
    () => {},
    () => createShipmentForOrder(ORDER_ID),
    () => mainCreateShipment(ORDER_ID),
  );
  assert.deepEqual(r.branch.requests, r.main.requests);
  assert.equal(r.branch.requests.length, 1, "one call: production's flow has no lookup, pickup or manifest step");
  assert.deepEqual(r.branch.db, r.main.db);
  assert.equal(r.branch.result.ok, true);
  assert.equal(r.branch.result.message, r.main.result.message);
  assert.equal(r.branch.result.waybill, r.main.result.waybill);

  // Pinned literally as well (read from origin/main manifest.ts + createShipment.ts).
  const req = r.branch.requests[0];
  assert.equal(req.method, "POST");
  assert.equal(req.path, "/api/cmu/create.json");
  assert.deepEqual(req.query, []);
  assert.equal(req.contentType, "application/x-www-form-urlencoded");
  assert.equal(req.authorization, "Token fake-delhivery-token");
  assert.equal(new URLSearchParams(req.body).get("format"), "json");
  assert.deepEqual(createPayload(req), {
    shipments: [
      {
        name: SHIP_ADDRESS.name,
        add: `${SHIP_ADDRESS.line1}, ${SHIP_ADDRESS.line2}`,
        pin: SHIP_ADDRESS.pincode,
        city: SHIP_ADDRESS.city,
        state: SHIP_ADDRESS.state,
        country: "India",
        phone: SHIP_ADDRESS.phone,
        order: ORDER_ID,
        payment_mode: "Prepaid",
        products_desc: "Men's Ivory Linen x1",
        total_amount: "1999",
        quantity: "1",
        shipping_mode: "Surface",
        address_type: "home",
        weight: "450",
      },
    ],
    pickup_location: { name: "CONROY TEST PICKUP" },
  });
  assert.equal(r.branch.result.message, `Shipment created — waybill ${r.branch.result.waybill}.`);
  const row = (r.branch.db.shipments as Record<string, unknown>[])[0];
  assert.equal(row.status, "Success");
  assert.equal(row.declared_g, 450);
  assert.deepEqual((r.branch.db.orders as Record<string, unknown>[])[0].fulfillment_status, "Manifested");
  assert.deepEqual((r.branch.db.notifications as Record<string, unknown>[]).map((n) => n.event), ["order_shipped"]);
  assert.equal(w.db.rows("shipments")[0].provider, "delhivery", "provider written explicitly");
});

test("COD, several items, one weight missing and one product gone: 650 g fallback, no dimensions, same message", async () => {
  const items = [
    { product_handle: "linen-ivory", title: "Men's Ivory Linen", size: "32", fit: "Straight fit", price: 1999, quantity: 2 },
    { product_handle: "linen-sage", title: "Men's Sage Linen", size: "32", fit: "Straight fit", price: 1899, quantity: 1 },
    { product_handle: "retired-handle", title: "Old Denim", size: "34", fit: "Slim", price: 999, quantity: 1 },
  ];
  const seed = () => seedOrder({ status: "cod_pending", subtotal: 6896, discount: 200, ship_line2: null }, items);
  const r = await twin(seed, () => {}, () => createShipmentForOrder(ORDER_ID), () => mainCreateShipment(ORDER_ID));
  assert.deepEqual(r.branch.requests, r.main.requests);
  assert.deepEqual(r.branch.db, r.main.db);
  assert.equal(r.branch.result.message, r.main.result.message);
  assert.match(r.branch.result.message, /Some items had no weight set; used a 650g default per unit\.$/);

  const shipment = createPayload(r.branch.requests[0]).shipments[0];
  assert.equal(shipment.weight, String(2 * 450 + 650 + 650));
  assert.equal(shipment.payment_mode, "COD");
  assert.equal(shipment.total_amount, "6696");
  assert.equal(shipment.cod_amount, "6696");
  assert.equal(shipment.quantity, "4");
  assert.equal(shipment.add, SHIP_ADDRESS.line1);
  assert.equal(shipment.products_desc, "Men's Ivory Linen x2, Men's Sage Linen x1, Old Denim x1");
  for (const k of ["shipment_width", "shipment_height", "shipment_length"]) assert.equal(k in shipment, false, `no ${k}`);
  assert.equal(w.db.rows("shipments")[0].package_length_cm ?? null, null, "Shiprocket's packaging rule not applied");
});

test("SHIPPING_PACKAGING / weight rule is Shiprocket's only: Delhivery books with no packaging config and no weights", async () => {
  const items = [{ product_handle: "linen-sage", title: "Men's Sage Linen", size: "32", fit: "Straight fit", price: 1899, quantity: 5 }];
  const r = await twin(
    () => seedOrder({ status: "cod_pending", subtotal: 9495 }, items),
    () => {},
    () => createShipmentForOrder(ORDER_ID),
    () => mainCreateShipment(ORDER_ID),
  );
  assert.equal(r.branch.result.ok, true, r.branch.result.message);
  assert.deepEqual(r.branch.requests, r.main.requests);
  assert.equal(createPayload(r.branch.requests[0]).shipments[0].weight, "3250");
});

test("Delhivery refusals: same request, same classification, message and failed row as production", async () => {
  const cases: [string, (stub: DelhiveryStub) => void][] = [
    ["no waybill (rmk)", (s) => (s.create = () => new Response(JSON.stringify({ success: false, rmk: "Pincode not serviceable", packages: [] }), { status: 200 }))],
    ["package remark", (s) => (s.create = () => new Response(JSON.stringify({ packages: [{ status: "Fail", remarks: ["Duplicate order id"] }] }), { status: 200 }))],
    ["HTTP 500", (s) => (s.create = () => new Response("upstream down", { status: 500 }))],
    ["HTTP 401", (s) => (s.create = () => new Response("bad token", { status: 401 }))],
    ["HTTP 400 phone", (s) => (s.create = () => new Response("phone number invalid", { status: 400 }))],
  ];
  for (const [name, configure] of cases) {
    const r = await twin(() => seedOrder({ status: "cod_pending" }), configure, () => createShipmentForOrder(ORDER_ID), () => mainCreateShipment(ORDER_ID));
    assert.deepEqual(r.branch.requests, r.main.requests, name);
    assert.deepEqual(r.branch.db, r.main.db, name);
    assert.equal(r.branch.result.ok, false, name);
    assert.equal(r.branch.result.message, r.main.result.message, name);
    assert.equal(r.branch.result.classification, r.main.result.classification, name);
  }
});

test("a failed row is retried with Delhivery (as production) — never a lookup first, never Shiprocket", async () => {
  const seed = () => {
    seedOrder({ status: "cod_pending" });
    w.db.seed("shipments", [{ id: SHIPMENT_ID, order_id: ORDER_ID, ref_no: ORDER_ID, provider: "delhivery", waybill: null, status: "failed", create_response: { error: "x" } }]);
  };
  const r = await twin(seed, () => {}, () => createShipmentForOrder(ORDER_ID), () => mainCreateShipment(ORDER_ID));
  assert.deepEqual(r.branch.requests, r.main.requests);
  assert.deepEqual(r.branch.requests.map((q) => q.path), ["/api/cmu/create.json"]);
  assert.deepEqual(r.branch.db, r.main.db);
  assert.equal(r.branch.result.message, r.main.result.message);
});

test("an order already shipped is reported, not re-booked (same message as production)", async () => {
  const r = await twin(() => seedBooked(), () => {}, () => createShipmentForOrder(ORDER_ID), () => mainCreateShipment(ORDER_ID));
  assert.deepEqual(r.branch.requests, []);
  assert.deepEqual(r.main.requests, []);
  assert.equal(r.branch.result.message, r.main.result.message);
  assert.equal(r.branch.result.alreadyShipped, true);
});

test("a cancelled order is never sent (same as production)", async () => {
  const r = await twin(() => seedOrder({ status: "cancelled", fulfillment_status: "Cancelled" }), () => {}, () => createShipmentForOrder(ORDER_ID), () => mainCreateShipment(ORDER_ID));
  assert.deepEqual(r.branch.requests, []);
  assert.deepEqual(r.main.requests, []);
  assert.equal(r.branch.result.message, r.main.result.message);
});

/* ─────────────────────────── automatic booking ─────────────────────────── */

test("COD checkout (default unset): booked automatically with Delhivery exactly as production's job does; zero Shiprocket", async () => {
  const res = await api(server.url, "POST", "/orders", {
    token: w.token(CUSTOMER),
    body: { paymentMethod: "cod", email: SHIP_EMAIL, phone: CUSTOMER, items: [{ productHandle: "linen-ivory", size: "32", quantity: 2 }], shipAddress: SHIP_ADDRESS },
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const orderId = res.body.data.id as string;
  for (let i = 0; i < 100 && !w.db.rows("shipments")[0]?.waybill; i++) await wait(20);
  await settle();
  const branchRequests = dl.requests();
  assert.deepEqual(branchRequests.map((q) => `${q.method} ${q.path}`), ["POST /api/cmu/create.json"]);
  noShiprocket();
  const row = w.db.rows("shipments")[0];
  assert.equal(row.provider, "delhivery");
  assert.match(String(row.waybill), /^DLV/);
  assert.equal(w.db.rows("shipment_jobs").find((j) => j.order_id === orderId)?.state, "done");
  assert.equal(w.db.rows("orders")[0].fulfillment_status, "Manifested");

  // Production's trigger (origin/main pricing.ts: enqueue + immediate attempt)
  // on the very same order rows.
  const order = { ...w.db.rows("orders").find((o) => o.id === orderId)! };
  const items = w.db.rows("order_items").filter((i) => i.order_id === orderId).map((i) => ({ ...i }));
  fresh();
  w.db.seed("orders", [{ ...order, fulfillment_status: "Pending" }]);
  w.db.seed("order_items", items);
  resetNet();
  await mainEnqueue(orderId);
  await mainFire(orderId);
  assert.deepEqual(branchRequests, dl.requests(), "the same create request as production's job sends");
  assert.equal(w.db.rows("shipment_jobs")[0].state, "done");
});

test("cron / admin drain with the default: Delhivery jobs run, nothing is polled, Shiprocket never contacted", async () => {
  seedOrder({ status: "cod_pending" });
  w.db.seed("shipment_jobs", [{ order_id: ORDER_ID, kind: "create", state: "queued", attempts: 0, next_run_at: new Date(Date.now() - 1000).toISOString() }]);
  w.db.seed("shipments", [{ order_id: "historical", ref_no: "historical", provider: "delhivery", waybill: "DLV0000999", status: "In Transit", stage: "booked" }]);
  const r = await runMaintenancePass();
  assert.equal(r.processed, 1);
  assert.equal(r.polled.result?.polled, 0, "production never polls Delhivery");
  assert.deepEqual(dl.requests().map((q) => q.path), ["/api/cmu/create.json"]);
  noShiprocket();
});

/* ─────────────────────────── cancellation ─────────────────────────── */

test("cancellation: every Delhivery reply is decided exactly as production (requests, stopped, blocked)", async () => {
  const failure = (error: string) => () => new Response(JSON.stringify({ status: "Failure", error }), { status: 200 });
  const trackStatus = (Status: string, StatusType: string) => () =>
    new Response(JSON.stringify({ ShipmentData: [{ Shipment: { AWB: "DLV0000042", Status: { Status, StatusType, StatusDateTime: "2026-12-03T10:00:00.000Z" } } }] }), { status: 200 });
  const cases: [string, (s: DelhiveryStub) => void, Record<string, unknown>?][] = [
    ["success (string)", () => {}],
    ["success (boolean)", (s) => (s.edit = () => new Response(JSON.stringify({ status: true }), { status: 200 }))],
    ["failure, but tracking says Cancelled", (s) => ((s.edit = failure("Unable to process")), (s.track = trackStatus("Cancelled", "CN")))],
    ["already cancelled", (s) => (s.edit = failure("Shipment already cancelled"))],
    ["waybill not found", (s) => (s.edit = failure("Waybill not found"))],
    ["in transit", (s) => (s.edit = failure("Shipment is in transit, cannot cancel"))],
    ["unresolved, booked", (s) => (s.edit = failure("Unable to process request"))],
    ["unresolved, never acknowledged", (s) => (s.edit = failure("Unable to process request")), { create_response: { success: false } }],
    ["HTTP 500", (s) => (s.edit = () => new Response("down", { status: 500 }))],
  ];
  for (const [name, configure, shipmentExtra] of cases) {
    const r = await twin(
      () => seedBooked({ status: "cod_pending" }, shipmentExtra ?? {}),
      configure,
      () => stopShipmentsForOrder(ORDER_ID),
      () => mainStopShipments(ORDER_ID),
    );
    assert.deepEqual(r.branch.requests, r.main.requests, name);
    const b = r.branch.result as Awaited<ReturnType<typeof stopShipmentsForOrder>>;
    assert.deepEqual({ stopped: b.stopped, ...(b.blocked ? { blocked: b.blocked } : {}) }, r.main.result, name);
    assert.deepEqual(b.pending, [], name);
  }
  // Pinned literally: production's cancel call.
  const r = await twin(() => seedBooked(), () => {}, () => stopShipmentsForOrder(ORDER_ID), () => mainStopShipments(ORDER_ID));
  assert.deepEqual(r.branch.requests, [
    { method: "POST", path: "/api/p/edit", query: [["format", "json"]], contentType: "application/json", authorization: "Token fake-delhivery-token", body: JSON.stringify({ waybill: "DLV0000042", cancellation: "true" }) },
  ]);
});

test("customer cancellation through the API: production's cancel request, order cancelled, zero Shiprocket", async () => {
  seedBooked({ status: "cod_pending" });
  const res = await api(server.url, "PATCH", `/orders/${ORDER_ID}/cancel`, { token: w.token(), body: { reason: "Changed my mind" } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const branchRequests = dl.requests();
  noShiprocket();
  assert.equal(w.db.rows("orders")[0].status, "cancelled");
  assert.equal(w.db.rows("shipments")[0].status, "Cancelled");

  fresh();
  seedBooked({ status: "cod_pending" });
  resetNet();
  await mainStopShipments(ORDER_ID);
  assert.deepEqual(branchRequests, dl.requests());
});

test("customer cancellation while Delhivery says in transit: 409 with production's message, nothing changes", async () => {
  seedBooked({ status: "cod_pending" });
  dl.edit = () => new Response(JSON.stringify({ status: "Failure", error: "Shipment has been picked up" }), { status: 200 });
  const res = await api(server.url, "PATCH", `/orders/${ORDER_ID}/cancel`, { token: w.token(), body: { reason: "Changed my mind" } });
  assert.equal(res.status, 409);
  assert.match(JSON.stringify(res.body), /already with the courier and can no longer be cancelled/);
  assert.equal(w.db.rows("orders")[0].status, "cod_pending");
  noShiprocket();
});

/* ─────────────────────────── tracking ─────────────────────────── */

test("admin tracking: production's tracking call and the same events/status", async () => {
  const r = await twin(
    () => seedBooked(),
    () => {},
    async () => (await api(server.url, "GET", `/admin/orders/${ORDER_ID}/shipment/track`, { headers: admin })).body,
    async () => {
      const res = fakeRes();
      await mainTrackShipment(asReq({ params: { orderId: ORDER_ID } }), asRes(res));
      return res.body as Record<string, any>;
    },
  );
  assert.deepEqual(r.branch.requests, r.main.requests);
  assert.deepEqual(r.branch.requests, [
    { method: "GET", path: "/api/v1/packages/json/", query: [["waybill", "DLV0000042"]], contentType: null, authorization: "Token fake-delhivery-token", body: "" },
  ]);
  const b = r.branch.result as Record<string, any>;
  const m = r.main.result as Record<string, any>;
  assert.equal(b.ok, m.ok);
  for (const k of ["waybill", "localStatus", "courierStatus", "events", "error"]) assert.deepEqual(b.data[k], m.data[k], k);
  assert.equal(b.data.provider, "delhivery");
  noShiprocket();
});

/* ─────────────────────────── webhook ─────────────────────────── */

test("Delhivery webhook: every payload shape gives production's response and database effects", async () => {
  const at = (h: number) => `2026-12-0${h}T10:00:00.000Z`;
  const cases: [string, unknown, string?, Record<string, unknown>?][] = [
    ["shape A (tracking-API nesting)", { ShipmentData: [{ Shipment: { AWB: "DLV0000042", Status: { Status: "In Transit", StatusType: "IT", StatusDateTime: at(2), StatusLocation: "Hub", Instructions: "moving" } } }] }],
    ["shape B (Shipment)", { Shipment: { AWB: "DLV0000042", Status: { Status: "Out for delivery", StatusType: "OFD", StatusDateTime: at(3) } } }],
    ["shape C (flat)", { AWB: "DLV0000042", Status: "Delivered", StatusType: "DL", StatusDateTime: at(4), StatusLoc: "Ahmedabad" }],
    ["shape B, status as a string", { Shipment: { AWB: "DLV0000042", Status: "Dispatched" } }],
    ["unknown status (rank 0)", { AWB: "DLV0000042", Status: "Bagged at hub", StatusType: "ZZ", StatusDateTime: at(2) }],
    ["lower rank than the order (In Transit after Delivered)", { AWB: "DLV0000042", Status: "In Transit", StatusType: "IT", StatusDateTime: at(5) }, undefined, { fulfillment_status: "Delivered" }],
    ["unknown waybill", { AWB: "DLV9999999", Status: "Delivered", StatusType: "DL", StatusDateTime: at(4) }],
    ["unrecognised shape", { hello: "world" }],
    ["bad token", { AWB: "DLV0000042", Status: "Delivered", StatusType: "DL", StatusDateTime: at(4) }, "wrong-token"],
  ];
  for (const [name, body, token, orderExtra] of cases) {
    const tok = token ?? "dl-hook-token";
    const r = await twin(
      () => seedBooked(orderExtra ?? {}),
      () => {},
      async () => {
        const res = await api(server.url, "POST", `/webhooks/delhivery/${tok}`, { body });
        return { status: res.status, body: res.body };
      },
      async () => {
        const res = fakeRes();
        await mainDelhiveryWebhook(asReq({ params: { token: tok }, body: JSON.parse(JSON.stringify(body)) }), asRes(res));
        return { status: res.statusCode, body: (res.body ?? {}) as Record<string, any> };
      },
    );
    assert.deepEqual(r.branch.result, r.main.result, name);
    assert.deepEqual(r.branch.db, r.main.db, name);
    assert.deepEqual(r.branch.requests, [], `${name}: a webhook makes no Delhivery call`);
  }
});

test("Delhivery webhook: a replayed scan is de-duplicated exactly as production", async () => {
  const body = { AWB: "DLV0000042", Status: "Delivered", StatusType: "DL", StatusDateTime: "2026-12-04T10:00:00.000Z" };
  const r = await twin(
    () => seedBooked(),
    () => {},
    async () => {
      await api(server.url, "POST", "/webhooks/delhivery/dl-hook-token", { body });
      const again = await api(server.url, "POST", "/webhooks/delhivery/dl-hook-token", { body });
      return { status: again.status, body: again.body };
    },
    async () => {
      for (let i = 0; i < 2; i++) {
        const res = fakeRes();
        await mainDelhiveryWebhook(asReq({ params: { token: "dl-hook-token" }, body: { ...body } }), asRes(res));
        if (i === 1) return { status: res.statusCode, body: res.body as Record<string, any> };
      }
      throw new Error("unreachable");
    },
  );
  assert.deepEqual(r.branch.result, r.main.result);
  assert.deepEqual(r.branch.result.body, { ok: true, applied: false, deduped: true, unmatched: false });
  assert.deepEqual(r.branch.db, r.main.db);
  assert.deepEqual((r.branch.db.notifications as Record<string, unknown>[]).map((n) => n.event), ["order_delivered"]);
});

/* ─────────────────────────── routing by row ─────────────────────────── */

test("existing provider='shiprocket' rows still route to Shiprocket (mock) under the Delhivery default", async () => {
  seedOrder({ status: "cod_pending" });
  w.db.seed("shipments", [{ id: SHIPMENT_ID, order_id: ORDER_ID, ref_no: ORDER_ID, provider: "shiprocket", waybill: null, status: "failed", stage: "failed" }]);
  const booked = await createShipmentForOrder(ORDER_ID);
  assert.equal(booked.ok, true, booked.message);
  assert.equal(booked.provider, "shiprocket");
  assert.match(String(w.db.rows("shipments")[0].waybill), /^MOCK/);
  assert.ok(w.shiprocket.calls.length > 0);
  assert.deepEqual(dl.requests(), [], "Delhivery not contacted for a Shiprocket row");

  const calls = w.shiprocket.calls.length;
  const tracked = await api(server.url, "GET", `/admin/orders/${ORDER_ID}/shipment/track`, { headers: admin });
  assert.equal(tracked.body.data.provider, "shiprocket");
  assert.ok(w.shiprocket.calls.length > calls);

  const cancelled = await api(server.url, "PATCH", `/orders/${ORDER_ID}/cancel`, { token: w.token(), body: { reason: "Changed my mind" } });
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  assert.ok(w.shiprocket.calls.some((c) => /cancel/.test(c.path)));
  assert.deepEqual(dl.requests(), []);
});

test("existing provider='delhivery' rows route to Delhivery; the operator move to Shiprocket is refused while Delhivery is the default", async () => {
  seedOrder({ status: "cod_pending" });
  w.db.seed("shipments", [{ id: SHIPMENT_ID, order_id: ORDER_ID, ref_no: ORDER_ID, provider: "delhivery", waybill: null, status: "failed" }]);
  const res = await api(server.url, "POST", `/admin/orders/${ORDER_ID}/shipment`, { headers: admin, body: { confirmNoDelhiveryBooking: true } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.data.provider, "delhivery");
  assert.deepEqual(dl.requests().map((q) => q.path), ["/api/cmu/create.json"]);
  noShiprocket();
});

test("Shiprocket-only admin steps do nothing for Delhivery: pickup/manifest not applicable, serviceability makes no call", async () => {
  seedBooked();
  const pickup = await api(server.url, "POST", `/admin/orders/${ORDER_ID}/shipment/pickup`, { headers: admin });
  assert.equal(pickup.status, 422);
  assert.match(pickup.body.message, /not part of the Delhivery flow/);
  const manifest = await api(server.url, "POST", `/admin/orders/${ORDER_ID}/shipment/manifest`, { headers: admin });
  assert.equal(manifest.status, 422);
  const svc = await api(server.url, "GET", "/admin/shipping/serviceability?pincode=380009&weightG=500", { headers: admin });
  assert.equal(svc.body.ok, false);
  assert.equal(svc.body.provider, "delhivery");
  assert.deepEqual(dl.requests(), [], "no Delhivery call");
  noShiprocket();
  const row = w.db.rows("shipments")[0];
  assert.equal(row.pickup_status ?? null, null, "nothing recorded on the row");
});

test("Delhivery shipments are never polled (production never polled)", async () => {
  seedBooked({}, { stage: "booked" });
  const r = await pollActiveShipments();
  assert.equal(r.polled, 0);
  assert.deepEqual(dl.requests(), []);
  noShiprocket();
});

/* ─────────────── the one deliberate difference (documented) ─────────────── */

test("DIFFERENCE vs production: order cancelled while the Delhivery booking is in flight → no extra call, order stays cancelled, flagged", async () => {
  seedOrder({ status: "cod_pending" });
  const book = dl.create;
  dl.create = (req) => {
    // The customer cancels while Delhivery is still answering.
    const o = w.db.rows("orders")[0];
    Object.assign(w.db.table("orders").find((r) => r.id === o.id)!, { status: "cancelled", fulfillment_status: "Cancelled" });
    return book(req);
  };
  const r = await createShipmentForOrder(ORDER_ID);
  await settle();
  // Same single Delhivery request as production — no cancel call added.
  assert.deepEqual(dl.requests().map((q) => q.path), ["/api/cmu/create.json"]);
  // Production would now overwrite Cancelled with Manifested and send "order_shipped".
  assert.equal(w.db.rows("orders")[0].fulfillment_status, "Cancelled");
  assert.deepEqual(w.db.rows("whatsapp_notifications").map((n) => n.event), []);
  assert.equal(r.ok, false);
  assert.match(r.message, /cancel it in the Delhivery panel/);
  const row = w.db.rows("shipments")[0];
  assert.match(String(row.waybill), /^DLV/, "the waybill Delhivery issued is kept");
  assert.equal(row.stage, "cancel_failed");
  noShiprocket();
});
