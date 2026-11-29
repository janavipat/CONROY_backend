import "./helpers/env.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildPackage, deriveSku, gramsToKg, parsePackagingConfig } from "../src/lib/shipping/package.js";
import { buildShiprocketOrder, istDateTime, shiprocketPhone } from "../src/lib/shipping/providers/shiprocket/payload.js";
import { milestoneFor, normalizeShiprocketStatus, shiprocketTimeToIso } from "../src/lib/shipping/providers/shiprocket/status-map.js";
import { eventForScan } from "../src/lib/orderNotifications.js";
import { paymentProblem, type PaymentIntentRow } from "../src/services/payments/razorpayPayments.js";
import type { CreateShipmentInput } from "../src/lib/shipping/provider.js";

/* ── SKU ────────────────────────────────────────────────────────────────── */

test("SKU: product SKU wins; otherwise handle-size, sanitised and bounded", () => {
  assert.equal(deriveSku("TW-NAVY", "twill-navy", "32"), "TW-NAVY");
  assert.equal(deriveSku(null, "men's linen", "32"), "men-s-linen-32");
  assert.equal(deriveSku("  ", "a", "b"), "a-b");
  assert.ok(deriveSku(null, "x".repeat(80), "32").length <= 50);
});

/* ── Package weight + dimensions ───────────────────────────────────────── */

const BOXES = parsePackagingConfig(
  JSON.stringify([
    { code: "S", maxUnits: 1, lengthCm: 30, breadthCm: 25, heightCm: 4, boxWeightG: 60 },
    { code: "M", maxUnits: 3, lengthCm: 35, breadthCm: 28, heightCm: 10, boxWeightG: 120 },
  ]),
);

test("package: single item — product weight + box weight, the box's own dimensions", () => {
  const r = buildPackage([{ title: "Linen", quantity: 1, weightG: 450 }], BOXES);
  assert.ok(r.ok);
  assert.deepEqual(r.pkg, { weightG: 510, productWeightG: 450, dimensionsCm: { length: 30, breadth: 25, height: 4 }, boxCode: "S", units: 1 });
});

test("package: multiple items — every unit counted (not one product's weight), smallest box that fits", () => {
  const r = buildPackage(
    [
      { title: "Linen", quantity: 1, weightG: 450 },
      { title: "Twill", quantity: 2, weightG: 520 },
    ],
    BOXES,
  );
  assert.ok(r.ok);
  assert.equal(r.pkg.productWeightG, 450 + 2 * 520);
  assert.equal(r.pkg.weightG, 450 + 2 * 520 + 120);
  assert.equal(r.pkg.boxCode, "M");
  assert.deepEqual(r.pkg.dimensionsCm, { length: 35, breadth: 28, height: 10 });
  assert.equal(gramsToKg(r.pkg.weightG), 1.61);
});

test("package: missing product weight is reported by name — never defaulted", () => {
  const r = buildPackage(
    [
      { title: "Linen", quantity: 1, weightG: null },
      { title: "Twill", quantity: 1, weightG: 0 },
      { title: "Denim", quantity: 1, weightG: 700 },
    ],
    BOXES,
  );
  assert.equal(r.ok, false);
  assert.match(r.ok ? "" : r.errors.join(" "), /weight .* not set for: Linen, Twill/);
});

test("package: no packaging configured, invalid configuration, or too many units — all refused", () => {
  const none = buildPackage([{ title: "Linen", quantity: 1, weightG: 450 }], parsePackagingConfig(""));
  assert.equal(none.ok, false);
  assert.match(none.ok ? "" : none.errors[0], /No packaging is configured/);

  const badCfg = parsePackagingConfig(JSON.stringify([{ code: "X", maxUnits: 1, lengthCm: 0.4, breadthCm: 25, heightCm: 4, boxWeightG: 60 }]));
  assert.equal(badCfg.boxes.length, 0);
  assert.match(badCfg.errors[0], /lengthCm/);
  assert.match(parsePackagingConfig("not json").errors[0], /not valid JSON/);

  const tooMany = buildPackage([{ title: "Linen", quantity: 4, weightG: 450 }], BOXES);
  assert.equal(tooMany.ok, false);
  assert.match(tooMany.ok ? "" : tooMany.errors[0], /No configured box holds 4 units/);

  const badQty = buildPackage([{ title: "Linen", quantity: 0, weightG: 450 }], BOXES);
  assert.equal(badQty.ok, false);
});

/* ── Payload builder + validation ──────────────────────────────────────── */

const ADDRESS = { name: "Asha Patel", phone: "+919876543210", line1: "12 Test Street", line2: "Near Test Circle", city: "Ahmedabad", state: "Gujarat", pincode: "380009", country: "India" };

function input(over: Partial<CreateShipmentInput> = {}): CreateShipmentInput {
  return {
    orderId: "11111111-2222-3333-4444-555555555555",
    orderDate: "2026-11-01T06:30:00.000Z",
    shipTo: ADDRESS,
    email: "asha.patel@example.test",
    paymentMode: "prepaid",
    currency: "INR",
    items: [
      { title: "Men's Ivory Linen", quantity: 1, sku: "linen-ivory-32", unitPrice: 1999, hsn: "6203" },
      { title: "Men's Navy Blue Cotton Twill", quantity: 2, sku: "TW-NAVY", unitPrice: 1699 },
    ],
    itemsTotal: 1999 + 2 * 1699,
    discount: 500,
    shippingCharges: 0,
    payable: 1999 + 2 * 1699 - 500,
    weightG: 1610,
    dimensionsCm: { length: 35, breadth: 28, height: 10 },
    ...over,
  };
}

test("payload: complete Create Custom Order body — order, customer, items, totals, parcel", () => {
  const r = buildShiprocketOrder(input());
  assert.ok(r.ok, r.ok ? "" : r.errors.join(" | "));
  const p = r.payload;
  assert.equal(p.order_id, "11111111-2222-3333-4444-555555555555", "the CONROY order id, unchanged");
  assert.equal(p.order_date, "2026-11-01 12:00", "IST, yyyy-mm-dd HH:mm");
  assert.equal(p.pickup_location, "Primary");
  assert.deepEqual(
    [p.billing_customer_name, p.billing_last_name, p.billing_address, p.billing_address_2, p.billing_city, p.billing_pincode, p.billing_state, p.billing_country, p.billing_email, p.billing_phone],
    ["Asha", "Patel", "12 Test Street", "Near Test Circle", "Ahmedabad", 380009, "Gujarat", "India", "asha.patel@example.test", 9876543210],
  );
  assert.equal(p.shipping_is_billing, true);
  assert.equal(p.shipping_customer_name, undefined, "no duplicate shipping block when it is the billing address");
  assert.deepEqual(p.order_items, [
    { name: "Men's Ivory Linen", sku: "linen-ivory-32", units: 1, selling_price: 1999, hsn: 6203 },
    { name: "Men's Navy Blue Cotton Twill", sku: "TW-NAVY", units: 2, selling_price: 1699 },
  ]);
  assert.equal(p.payment_method, "Prepaid");
  assert.deepEqual([p.sub_total, p.total_discount, p.shipping_charges, p.giftwrap_charges, p.transaction_charges], [4897, 500, 0, 0, 0]);
  assert.deepEqual([p.length, p.breadth, p.height, p.weight], [35, 28, 10, 1.61]);
});

test("payload: COD maps to COD", () => {
  const r = buildShiprocketOrder(input({ paymentMode: "cod" }));
  assert.ok(r.ok);
  assert.equal(r.payload.payment_method, "COD");
});

test("payload: a separate billing address sends the real delivery address in shipping_*", () => {
  const billTo = { ...ADDRESS, name: "Ravi Shah", line1: "1 Office Road", city: "Surat", pincode: "395003", phone: "9123456780" };
  const r = buildShiprocketOrder(input({ billTo }));
  assert.ok(r.ok);
  assert.equal(r.payload.shipping_is_billing, false);
  assert.equal(r.payload.billing_city, "Surat");
  assert.equal(r.payload.billing_customer_name, "Ravi");
  assert.deepEqual(
    [r.payload.shipping_customer_name, r.payload.shipping_address, r.payload.shipping_city, r.payload.shipping_pincode, r.payload.shipping_phone],
    ["Asha", "12 Test Street", "Ahmedabad", 380009, 9876543210],
  );
});

test("payload validation: every problem reported together, nothing invented", () => {
  const r = buildShiprocketOrder(
    input({
      email: "",
      shipTo: { ...ADDRESS, pincode: "38009", phone: "12345", city: "" },
      items: [{ title: "Men's Ivory Linen", quantity: 0, sku: "", unitPrice: 0 }],
      itemsTotal: 1999,
      payable: 1999,
      discount: 0,
      weightG: 0,
      dimensionsCm: { length: 0.5, breadth: 28, height: 10 },
    }),
  );
  assert.equal(r.ok, false);
  const all = r.ok ? "" : r.errors.join(" | ");
  for (const expected of [/email is missing/, /PIN code "38009"/, /10-digit/, /city is missing/, /SKU is missing/, /quantity/, /selling price/, /does not match its items/, /length must be more than 0\.5/, /weight must be more than 0/]) {
    assert.match(all, expected);
  }
});

test("payload validation: totals, currency and HSN format", () => {
  const wrongPayable = buildShiprocketOrder(input({ payable: 1 }));
  assert.equal(wrongPayable.ok, false);
  const usd = buildShiprocketOrder(input({ currency: "USD" }));
  assert.match(usd.ok ? "" : usd.errors.join(), /INR/);
  const badHsn = buildShiprocketOrder(input({ items: [{ title: "X", quantity: 1, sku: "x", unitPrice: 1999, hsn: "62A3" }], itemsTotal: 1999, discount: 0, payable: 1999 }));
  assert.match(badHsn.ok ? "" : badHsn.errors.join(), /HSN/);
  const tooBigDiscount = buildShiprocketOrder(input({ discount: 99999, payable: input().itemsTotal - 99999 }));
  assert.equal(tooBigDiscount.ok, false);
});

test("helpers: phone and IST date", () => {
  assert.equal(shiprocketPhone("+91 98765-43210"), "9876543210");
  assert.equal(shiprocketPhone("09876543210"), "9876543210");
  assert.equal(shiprocketPhone("12345"), null);
  assert.equal(shiprocketPhone("5876543210"), null, "Indian mobiles start 6–9");
  assert.equal(istDateTime("2026-11-01T18:45:00.000Z"), "2026-11-02 00:15");
});

/* ── Tracking status map ────────────────────────────────────────────────── */

test("status map: ranks, IST timestamps, customer milestones", () => {
  assert.equal(shiprocketTimeToIso("23 05 2023 11:43:52"), "2023-05-23T06:13:52.000Z");
  assert.equal(shiprocketTimeToIso("2022-07-19 11:37:00"), "2022-07-19T06:07:00.000Z");
  const delivered = normalizeShiprocketStatus({ awb: "A", code: 7, label: "DELIVERED", at: "2022-07-19 11:37:00", payload: {} });
  assert.deepEqual([delivered?.internalStatus, delivered?.rank, delivered?.milestone], ["Delivered", 4, "delivered"]);
  const lost = normalizeShiprocketStatus({ awb: "A", code: 12, label: "LOST", at: "2022-07-19 11:37:00", payload: {} });
  assert.equal(lost?.rank, 0, "lost is recorded for a person, never auto-cancelled");
  assert.equal(normalizeShiprocketStatus({ awb: "A", code: 7, label: "x", at: undefined, payload: {} }), null, "no timestamp → rejected");
  assert.deepEqual([42, 18, 17, 7, 21, 5].map((c) => milestoneFor(c)), ["picked_up", "in_transit", "out_for_delivery", "delivered", "delivery_exception", undefined]);
  assert.equal(eventForScan({ milestone: "picked_up", internalStatus: "Shipped" }), "order_picked_up");
  assert.equal(eventForScan({ milestone: undefined, internalStatus: "Manifested" }), null, "label/manifest scans message nobody");
  assert.equal(eventForScan({ milestone: undefined, internalStatus: "Cancelled" }), "order_cancelled");
});

/* ── Payments ───────────────────────────────────────────────────────────── */

test("payment acceptance rules", () => {
  const intent = { razorpay_order_id: "order_1", amount_paise: 139900, currency: "INR" } as PaymentIntentRow;
  const pay = { id: "pay_1", order_id: "order_1", status: "captured", captured: true, amount: 139900, currency: "INR" };
  assert.equal(paymentProblem(pay, intent), null);
  assert.equal(paymentProblem({ ...pay, amount: 1 }, intent)?.kind, "mismatch");
  assert.equal(paymentProblem({ ...pay, currency: "USD" }, intent)?.kind, "mismatch");
  assert.equal(paymentProblem({ ...pay, order_id: "order_2" }, intent)?.kind, "mismatch");
  assert.equal(paymentProblem({ ...pay, status: "authorized", captured: false }, intent)?.kind, "not_captured_yet");
  assert.equal(paymentProblem({ ...pay, status: "failed", captured: false }, intent)?.kind, "failed");
});
