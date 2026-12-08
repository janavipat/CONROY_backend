import "./helpers/env-shiprocket-whatsapp.js";
import { test, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { stubHost, json, outbound } from "./helpers/net.js";
import { newWorld, startServer, api, CUSTOMER, type World } from "./helpers/world.js";
import { env } from "../src/config/env.js";
import {
  __liveTransportForTests,
  __resetShiprocketTokenForTests,
  __setShiprocketTransportForTests,
} from "../src/lib/shipping/providers/shiprocket/transport.js";
import { createShipmentForOrder } from "../src/services/shipping/createShipment.js";
import { confirmOrderFulfilment } from "../src/lib/pricing.js";
import { CREATE_ORDER_PATH } from "../scripts/shiprocket-readonly.js";

/**
 * The customer's WhatsApp order confirmation for Shiprocket orders: sent once
 * Shiprocket has accepted the order — never before, never twice, never on a
 * refusal — through the existing approved "conroy_order_confirmed" template.
 * Live WhatsApp delivery against a stubbed Meta; nothing real is reached.
 */

const SR = "shiprocket-api.test";
const GRAPH = "graph.facebook.com";
const settle = () => new Promise((r) => setTimeout(r, 60));

let w: World;
let server: Awaited<ReturnType<typeof startServer>>;
let srCreate: "ok" | "refuse" = "ok";
let srCreates = 0;
let createdFor = "";
let meta: "ok" | "fail" = "ok";
let metaSends: Record<string, any>[] = [];

before(async () => {
  stubHost(SR, (req) => {
    const p = req.url.pathname;
    if (p.endsWith("/auth/login")) return json({ token: "t" });
    if (p.endsWith("/courier/serviceability/")) {
      return json({ data: { available_courier_companies: [{ courier_company_id: 51, courier_name: "Blue Dart Air", rate: 90, cod: 1, blocked: 0 }], recommended_courier_company_id: 51 } });
    }
    if (p === CREATE_ORDER_PATH) {
      if (srCreate === "refuse") return json({ message: "Invalid delivery pincode", status_code: 422 }, 422);
      srCreates++;
      createdFor = JSON.parse(req.body || "{}").order_id ?? "";
      return json({ order_id: 9001, shipment_id: 9101, status: "NEW", status_code: 1 });
    }
    if (p === "/v1/external/orders" && req.method === "GET") {
      return json({ data: srCreates ? [{ id: 9001, channel_order_id: createdFor, status: "NEW", shipments: [{ id: 9101, awb: "", courier: "" }] }] : [] });
    }
    return json({ message: `unexpected ${req.method} ${p}` }, 500);
  });
  stubHost(GRAPH, (req) => {
    const body = JSON.parse(req.body || "{}");
    metaSends.push(body);
    if (meta === "fail") return json({ error: { message: "(#131026) Message undeliverable", code: 131026 } }, 400);
    return json({ messaging_product: "whatsapp", contacts: [{ input: body.to, wa_id: body.to }], messages: [{ id: `wamid.TEST${metaSends.length}` }] });
  });
  server = await startServer();
});
after(async () => server.close());
beforeEach(() => {
  w = newWorld();
  srCreate = "ok";
  srCreates = 0;
  createdFor = "";
  meta = "ok";
  metaSends = [];
  __resetShiprocketTokenForTests();
  __setShiprocketTransportForTests(__liveTransportForTests());
});
afterEach(() => __setShiprocketTransportForTests(null));

const confirmations = () => w.db.rows("whatsapp_notifications").filter((n) => n.event === "order_confirmed");
const confirmationSends = () => metaSends.filter((b) => b.template?.name === "conroy_order_confirmed");
const paramsOf = (b: Record<string, any>) => (b.template.components?.[0]?.parameters ?? []).map((p: { text: string }) => p.text);

test("set-up: production's Shiprocket order-only mode with live WhatsApp delivery", () => {
  assert.equal(env.whatsappDelivery, "live");
  assert.equal(env.shiprocketLiveOrderCreateAllowed, true);
  assert.equal(env.shiprocketLiveBookingAllowed, false, "no AWB");
  assert.equal(env.SHIPROCKET_AUTO_BOOKING, "order");
});

test("COD checkout → Shiprocket order created → exactly one WhatsApp confirmation, on the approved template", async () => {
  const res = await api(server.url, "POST", "/orders", {
    token: w.token(),
    body: {
      paymentMethod: "cod",
      email: "asha.patel@example.test",
      items: [{ productHandle: "linen-ivory", size: "32", quantity: 1 }],
      shipAddress: { name: "Asha Patel", phone: CUSTOMER, line1: "12 Test Street", city: "Ahmedabad", state: "Gujarat", pincode: "380009" },
    },
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  await settle();
  const placed = w.db.rows("orders")[0];
  const orderId = placed.id as string;
  const billed = (Number(placed.subtotal) - Number(placed.discount ?? 0)).toLocaleString("en-IN");

  const ship = w.db.rows("shipments")[0];
  assert.equal(ship.provider, "shiprocket");
  assert.equal(ship.stage, "order_created");
  assert.equal(ship.waybill ?? null, null, "no AWB");
  assert.equal(srCreates, 1);

  assert.equal(confirmationSends().length, 1, "one message to Meta");
  const sent = confirmationSends()[0];
  assert.equal(sent.to, CUSTOMER.replace("+", ""));
  assert.equal(sent.template.language.code, "en");
  assert.deepEqual(paramsOf(sent), ["Asha", orderId.slice(0, 8).toUpperCase(), billed], "name, order ref, billed total");

  const log = confirmations();
  assert.equal(log.length, 1);
  assert.equal(log[0].status, "sent");
  assert.equal(log[0].template, "conroy_order_confirmed");
  assert.match(String(log[0].message_id), /^wamid\.TEST/);
});

test("prepaid: a verified payment is confirmed once Shiprocket accepts it; an unverified or unpaid order is never messaged", async () => {
  const paid = w.seedOrder({ status: "paid", razorpay_payment_id: "pay_TEST1" });
  await confirmOrderFulfilment(paid as any, 5_000);
  await settle();
  assert.equal(w.db.rows("shipments").find((s) => s.order_id === paid.id)?.stage, "order_created");
  assert.equal(confirmations().filter((n) => n.order_id === paid.id && n.status === "sent").length, 1);

  for (const o of [w.seedOrder({ status: "paid" }), w.seedOrder({ status: "pending" })]) {
    const r = await createShipmentForOrder(o.id as string);
    assert.equal(r.ok, false);
    await settle();
    assert.equal(confirmations().filter((n) => n.order_id === o.id).length, 0, `no message for ${String(o.status)}`);
  }
  assert.equal(srCreates, 1, "only the verified order reached Shiprocket");
});

test("Shiprocket refuses the order → no confirmation is sent", async () => {
  srCreate = "refuse";
  const order = w.seedOrder();
  await confirmOrderFulfilment(order as any, 5_000);
  await settle();
  assert.equal(w.db.rows("shipments")[0].stage, "failed");
  assert.equal(confirmations().length, 0);
  assert.equal(confirmationSends().length, 0, "nothing sent to Meta");
});

test("failure, then admin retry succeeds → one confirmation; further retries send nothing more", async () => {
  srCreate = "refuse";
  const order = w.seedOrder();
  const id = order.id as string;
  await confirmOrderFulfilment(order as any, 5_000);
  await settle();
  assert.equal(confirmationSends().length, 0);

  srCreate = "ok";
  const retry = await createShipmentForOrder(id, { trigger: "admin" });
  assert.equal(retry.ok, true, retry.message);
  await settle();
  assert.equal(confirmationSends().length, 1, "confirmed once Shiprocket accepted it");

  for (let i = 0; i < 3; i++) {
    await createShipmentForOrder(id, { trigger: "admin" });
    await createShipmentForOrder(id);
  }
  await settle();
  assert.equal(srCreates, 1, "one Shiprocket order");
  assert.equal(confirmationSends().length, 1, "still one message");
  assert.equal(confirmations().filter((n) => n.status === "sent").length, 1);
});

test("concurrent attempts for one order produce one message", async () => {
  const order = w.seedOrder();
  const id = order.id as string;
  await Promise.all([createShipmentForOrder(id), createShipmentForOrder(id, { trigger: "admin" }), createShipmentForOrder(id)]);
  await settle();
  assert.equal(srCreates, 1);
  assert.equal(confirmationSends().length, 1);
});

test("WhatsApp failure: recorded as failed, the order and Shiprocket order stand, no phone number in the log line", async () => {
  meta = "fail";
  const errors: string[] = [];
  const orig = console.error;
  console.error = (...a: unknown[]) => errors.push(a.map(String).join(" "));
  try {
    const order = w.seedOrder();
    const r = await createShipmentForOrder(order.id as string);
    assert.equal(r.ok, true, "the Shiprocket order is unaffected");
    await settle();
  } finally {
    console.error = orig;
  }
  assert.equal(w.db.rows("shipments")[0].stage, "order_created");
  assert.equal(w.db.rows("orders")[0].status, "cod_pending");
  const log = confirmations();
  assert.equal(log.length, 1);
  assert.equal(log[0].status, "failed");
  assert.match(String(log[0].error), /131026/);
  const line = errors.find((e) => e.includes("order_confirmed failed"));
  assert.ok(line, "the failure is logged");
  assert.ok(!line!.includes(CUSTOMER) && !line!.includes(CUSTOMER.slice(3)), "no phone number in the log");
});

test("Delhivery orders: confirmed at checkout exactly as before, whatever the booking outcome", async () => {
  const order = w.seedOrder();
  // A Delhivery row (an order booked before the switch, or a Delhivery default).
  w.db.seed("shipments", [{ order_id: order.id, provider: "delhivery", status: "pending" }]);
  await confirmOrderFulfilment(order as any, 1_000);
  await settle();
  assert.equal(confirmationSends().length, 1, "sent at checkout, as production always did");
  assert.equal(srCreates, 0, "never sent to Shiprocket");
});

test("unauthenticated checkout is refused and messages no one", async () => {
  const res = await api(server.url, "POST", "/orders", {
    body: { paymentMethod: "cod", items: [{ productHandle: "linen-ivory", size: "32", quantity: 1 }] },
  });
  assert.equal(res.status, 401);
  await settle();
  assert.equal(metaSends.length, 0);
  assert.equal(outbound.filter((r) => r.url.host === SR).length, 0);
});
