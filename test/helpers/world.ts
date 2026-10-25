import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import { FakeSupabase } from "./fakeSupabase.js";
import { stubHost, json, resetNet, outbound } from "./net.js";
import { __setSupabaseClientsForTests } from "../../src/lib/supabase.js";
import { createApp } from "../../src/app.js";
import { issueCustomerSession } from "../../src/lib/customerSession.js";
import { getShiprocketMock } from "../../src/lib/shipping/providers/shiprocket/transport.js";
import { resetSoftDeleteProbe } from "../../src/lib/softDelete.js";
import { env } from "../../src/config/env.js";

export const CUSTOMER = "+919876543210";
export const OTHER_CUSTOMER = "+919000000001";

export const SHIP_ADDRESS = {
  name: "Asha Patel",
  phone: "+919876543210",
  line1: "12 Test Street",
  line2: "Near Test Circle",
  city: "Ahmedabad",
  state: "Gujarat",
  pincode: "380009",
  country: "India",
};

/* ───────────────────────────── Razorpay stub ───────────────────────────── */

export interface StubPayment {
  id: string;
  order_id: string;
  status: string;
  captured: boolean;
  amount: number;
  currency: string;
}

export class RazorpayStub {
  orders = new Map<string, { id: string; amount: number; currency: string; receipt: string }>();
  payments = new Map<string, StubPayment>();
  private n = 0;

  install() {
    stubHost("api.razorpay.com", async (req) => {
      const p = req.url.pathname;
      if (req.method === "POST" && p === "/v1/orders") {
        const body = JSON.parse(req.body);
        const id = `order_TEST${++this.n}`;
        const order = { id, amount: body.amount, currency: body.currency, receipt: body.receipt, status: "created" };
        this.orders.set(id, order);
        return json(order);
      }
      let m = p.match(/^\/v1\/payments\/(.+)$/);
      if (req.method === "GET" && m) {
        const pay = this.payments.get(decodeURIComponent(m[1]));
        return pay ? json(pay) : json({ error: { code: "BAD_REQUEST_ERROR" } }, 404);
      }
      m = p.match(/^\/v1\/orders\/(.+)\/payments$/);
      if (req.method === "GET" && m) {
        return json({ items: [...this.payments.values()].filter((x) => x.order_id === decodeURIComponent(m![1])) });
      }
      return json({ error: "unhandled" }, 404);
    });
  }

  /** Simulates the customer paying in the checkout widget. */
  pay(orderId: string, opts: Partial<StubPayment> = {}): StubPayment {
    const order = this.orders.get(orderId);
    const payment: StubPayment = {
      id: `pay_TEST${++this.n}`,
      order_id: orderId,
      status: "captured",
      captured: true,
      amount: order?.amount ?? 0,
      currency: order?.currency ?? "INR",
      ...opts,
    };
    this.payments.set(payment.id, payment);
    return payment;
  }

  /** The signature Razorpay Checkout hands the browser. */
  sign(orderId: string, paymentId: string, secret = env.RAZORPAY_KEY_SECRET): string {
    return crypto.createHmac("sha256", secret).update(`${orderId}|${paymentId}`).digest("hex");
  }

  webhookSignature(raw: string, secret = env.RAZORPAY_WEBHOOK_SECRET): string {
    return crypto.createHmac("sha256", secret).update(raw).digest("hex");
  }
}

/* ───────────────────────────── Delhivery stub ──────────────────────────── */

export class DelhiveryStub {
  creates: Record<string, unknown>[] = [];
  cancels: string[] = [];
  /** Waybills looked up through the tracking API. */
  trackCalls: string[] = [];
  /** Bookings Delhivery "already has" for an order id (ref_ids lookups). */
  existingByRef = new Map<string, string>();
  /** Next cancel reply; default success. */
  cancelReply: { status: number; body: unknown } = { status: 200, body: { status: "Success" } };
  private n = 0;

  install() {
    stubHost("delhivery.test", async (req) => {
      const p = req.url.pathname;
      if (req.method === "POST" && p === "/api/cmu/create.json") {
        const form = new URLSearchParams(req.body);
        const data = JSON.parse(form.get("data") ?? "{}");
        this.creates.push(data);
        const waybill = `DLV${String(++this.n).padStart(6, "0")}`;
        return json({ success: true, packages: [{ waybill, status: "Success", refnum: data.shipments?.[0]?.order }] });
      }
      if (req.method === "POST" && p === "/api/p/edit") {
        this.cancels.push(JSON.parse(req.body).waybill);
        return json(this.cancelReply.body, this.cancelReply.status);
      }
      if (req.method === "GET" && p === "/api/v1/packages/json/") {
        const waybill = req.url.searchParams.get("waybill");
        if (waybill) {
          this.trackCalls.push(waybill);
          return json({ ShipmentData: [{ Shipment: { AWB: waybill, Status: { Status: "In Transit", StatusType: "IT", StatusDateTime: "2026-10-24T10:00:00Z", StatusLocation: "Ahmedabad Hub" }, Scans: [{ ScanDetail: { Scan: "Manifested", ScanType: "UD", ScanDateTime: "2026-10-23T09:00:00Z", ScannedLocation: "Ahmedabad" } }] } }] });
        }
        const ref = req.url.searchParams.get("ref_ids");
        const awb = ref ? this.existingByRef.get(ref) : undefined;
        return json({ ShipmentData: awb ? [{ Shipment: { AWB: awb, ReferenceNo: ref, Status: { Status: "Manifested" } } }] : [] });
      }
      return json({ error: "unhandled" }, 404);
    });
  }
}

/* ─────────────────────────────── The world ─────────────────────────────── */

export interface World {
  db: FakeSupabase;
  razorpay: RazorpayStub;
  delhivery: DelhiveryStub;
  shiprocket: ReturnType<typeof getShiprocketMock>;
  token(phone?: string): string;
  seedOrder(o?: Record<string, unknown>, items?: Record<string, unknown>[]): Record<string, unknown>;
}

export function newWorld(): World {
  const db = new FakeSupabase();
  __setSupabaseClientsForTests(db);
  resetSoftDeleteProbe();
  resetNet();

  db.seed("products", [
    { handle: "linen-ivory", title: "Men's Ivory Linen", fit: "Straight fit", price: 1999, currency: "INR", sizes: ["30", "32", "34"], stock: 10, weight_g: 450, length_cm: 30, width_cm: 25, height_cm: 3, sku: null, is_shippable: true },
    { handle: "twill-navy", title: "Men's Navy Blue Cotton Twill", fit: "Straight fit", price: 1699, currency: "INR", sizes: ["30", "32"], stock: 10, weight_g: null, length_cm: null, width_cm: null, height_cm: null, sku: "TW-NAVY", is_shippable: true },
  ]);

  const razorpay = new RazorpayStub();
  razorpay.install();
  const delhivery = new DelhiveryStub();
  delhivery.install();
  const shiprocket = getShiprocketMock();
  shiprocket.reset();

  return {
    db,
    razorpay,
    delhivery,
    shiprocket,
    token: (phone = CUSTOMER) => issueCustomerSession(phone),
    seedOrder(o = {}, items) {
      const [order] = db.seed("orders", [
        {
          email: "",
          full_name: SHIP_ADDRESS.name,
          phone: CUSTOMER,
          subtotal: 1999,
          discount: 0,
          status: "cod_pending",
          ship_name: SHIP_ADDRESS.name,
          ship_phone: SHIP_ADDRESS.phone,
          ship_line1: SHIP_ADDRESS.line1,
          ship_line2: SHIP_ADDRESS.line2,
          ship_city: SHIP_ADDRESS.city,
          ship_state: SHIP_ADDRESS.state,
          ship_pincode: SHIP_ADDRESS.pincode,
          ship_country: "India",
          ...o,
        },
      ]);
      db.seed(
        "order_items",
        (items ?? [{ product_handle: "linen-ivory", title: "Men's Ivory Linen", size: "32", fit: "Straight fit", price: 1999, quantity: 1 }]).map((i) => ({
          ...i,
          order_id: order.id,
        })),
      );
      return order;
    },
  };
}

/* ──────────────────────────────── Server ───────────────────────────────── */

export async function startServer(): Promise<{ url: string; close: () => Promise<void> }> {
  const app = createApp();
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/api`,
    close: () => new Promise((r) => server.close(() => r())),
  };
}

export async function api(
  base: string,
  method: string,
  path: string,
  opts: { body?: unknown; token?: string; headers?: Record<string, string>; raw?: string } = {},
): Promise<{ status: number; body: Record<string, any> }> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
      ...(opts.headers ?? {}),
    },
    body: opts.raw ?? (opts.body !== undefined ? JSON.stringify(opts.body) : undefined),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : {} };
}

export { outbound };
