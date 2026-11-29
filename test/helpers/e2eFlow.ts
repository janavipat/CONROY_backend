import { api, CUSTOMER, SHIP_ADDRESS, SHIP_EMAIL, type World } from "./world.js";
import { blocked, outbound } from "./net.js";
import { __setShiprocketTransportForTests, getShiprocketMock, type SrRequest } from "../../src/lib/shipping/providers/shiprocket/transport.js";

/**
 * One complete local order, end to end, through the real application code:
 * checkout → payment confirmation → automatic Shiprocket booking (mock) →
 * tracking webhooks → simulated WhatsApp → admin view.
 *
 * Runs only against the in-memory test database, the Razorpay stub and the
 * Shiprocket mock, behind the network guard — shared by e2e-local.test.ts
 * (assertions) and scripts/local-e2e.ts (printed report).
 */

export interface E2EResult {
  orderId: string;
  checkout: { status: number };
  payment: { status: number; orderStatus: unknown };
  shiprocketExchange: { request: string; body?: unknown; query?: unknown; status: number; response: unknown }[];
  payload: Record<string, unknown>;
  webhooks: { event: string; status: number; result: unknown }[];
  whatsapp: Record<string, unknown>[];
  adminOrder: Record<string, unknown>;
  finalOrder: Record<string, unknown>;
  network: { outbound: string[]; blocked: string[] };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function runLocalE2E(serverUrl: string, w: World): Promise<E2EResult> {
  // Record every mock Shiprocket request and its response.
  const mock = getShiprocketMock();
  const exchange: E2EResult["shiprocketExchange"] = [];
  __setShiprocketTransportForTests(async <T>(req: SrRequest) => {
    const res = await mock.transport<T>(req);
    exchange.push({ request: `${req.method} ${req.path}`, body: req.body, query: req.query, status: res.status, response: res.body });
    return res;
  });

  try {
    // 1. Checkout — a CONROY trousers product, paid online.
    const items = [{ productHandle: "linen-ivory", size: "32", quantity: 1 }];
    const start = await api(serverUrl, "POST", "/payments/razorpay/order", {
      token: w.token(CUSTOMER),
      body: { items, shipAddress: SHIP_ADDRESS, fullName: SHIP_ADDRESS.name, email: SHIP_EMAIL },
    });

    // 2. Payment confirmation (Razorpay stub: signed, captured).
    const pay = w.razorpay.pay(start.body.orderId);
    const verify = await api(serverUrl, "POST", "/payments/razorpay/verify", {
      token: w.token(CUSTOMER),
      body: { razorpayOrderId: start.body.orderId, razorpayPaymentId: pay.id, razorpaySignature: w.razorpay.sign(start.body.orderId, pay.id), shipAddress: SHIP_ADDRESS },
    });
    const order = w.db.rows("orders")[0];
    const orderId = order.id as string;

    // 3. The automatic booking (queued at confirmation, fired immediately).
    for (let i = 0; i < 100 && !w.db.rows("shipments")[0]?.waybill; i++) await wait(20);
    const awb = String(w.db.rows("shipments")[0]?.waybill ?? "");

    // 4. Tracking webhooks, shaped like the docs' sample body.
    const hook = (id: number, label: string, ts: string) => ({
      awb, courier_name: w.db.rows("shipments")[0]?.courier_name, current_status: label, current_status_id: id, shipment_status: label, shipment_status_id: id,
      current_timestamp: ts, order_id: orderId, sr_order_id: Number(w.db.rows("shipments")[0]?.provider_order_id),
      scans: [{ date: ts, status: "X", activity: label, location: "Ahmedabad Hub", "sr-status": String(id), "sr-status-label": label }],
    });
    const webhooks: E2EResult["webhooks"] = [];
    const steps: [number, string, string][] = [
      [42, "PICKED UP", "24 11 2026 11:00:00"],
      [18, "IN TRANSIT", "24 11 2026 19:30:00"],
      [17, "OUT FOR DELIVERY", "26 11 2026 09:15:00"],
      [7, "DELIVERED", "26 11 2026 13:40:00"],
    ];
    for (const [id, label, ts] of steps) {
      if (id === 7) mock.setStatus(awb, 7, "DELIVERED", "2026-11-26 13:40:00"); // the courier really reports it
      const r = await api(serverUrl, "POST", "/webhooks/courier/ship-events", { body: hook(id, label, ts), headers: { "x-api-key": "sr-hook-token" } });
      webhooks.push({ event: label, status: r.status, result: r.body });
    }
    await wait(80); // fire-and-forget notifications settle

    // 5. What the admin panel shows.
    const adminOrder = await api(serverUrl, "GET", `/admin/orders/${orderId}`, { headers: { "x-admin-key": "test-admin-key" } });

    return {
      orderId,
      checkout: { status: start.status },
      payment: { status: verify.status, orderStatus: order.status },
      shiprocketExchange: exchange,
      payload: (exchange.find((e) => e.request.endsWith("/orders/create/adhoc"))?.body ?? {}) as Record<string, unknown>,
      webhooks,
      whatsapp: w.db.rows("whatsapp_notifications"),
      adminOrder: adminOrder.body.data,
      finalOrder: w.db.rows("orders")[0],
      network: { outbound: outbound.map((r) => r.url.host), blocked: [...blocked] },
    };
  } finally {
    __setShiprocketTransportForTests(null);
  }
}

/* ── Masking for the printed report ─────────────────────────────────────── */

const maskText = (s: string) => s.replace(/[A-Za-z]/g, (c, i: number) => (i === 0 ? c : "*")).replace(/\s(\S)/g, " $1");
const maskName = (s: unknown) => String(s ?? "").split(/\s+/).map((p) => (p ? p[0] + "*".repeat(Math.max(1, p.length - 1)) : p)).join(" ");
const maskDigits = (s: unknown, keepStart = 2, keepEnd = 2) => {
  const v = String(s ?? "");
  return v.length <= keepStart + keepEnd ? "*".repeat(v.length) : v.slice(0, keepStart) + "*".repeat(v.length - keepStart - keepEnd) + v.slice(-keepEnd);
};
const maskEmail = (s: unknown) => String(s ?? "").replace(/^(.).*(@.*)$/, "$1***$2");

const PII: Record<string, (v: unknown) => unknown> = {
  billing_customer_name: maskName,
  billing_last_name: maskName,
  shipping_customer_name: maskName,
  shipping_last_name: maskName,
  billing_address: () => "[masked]",
  billing_address_2: () => "[masked]",
  shipping_address: () => "[masked]",
  shipping_address_2: () => "[masked]",
  billing_phone: (v) => maskDigits(v),
  shipping_phone: (v) => maskDigits(v),
  billing_email: maskEmail,
  shipping_email: maskEmail,
  to_phone: (v) => maskDigits(v, 3, 2),
  token: () => "[secret]",
  password: () => "[secret]",
};

/** Deep copy with personal data and secrets masked. */
export function mask<T>(value: T): T {
  if (Array.isArray(value)) return value.map(mask) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, PII[k] ? PII[k](v) : mask(v)])) as T;
  }
  return value;
}

export { maskText };
