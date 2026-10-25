import "./helpers/env.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildPackage, deriveSku, parseDimensions } from "../src/lib/shipping/package.js";
import { normalizeShiprocketStatus, shiprocketTimeToIso } from "../src/lib/shipping/providers/shiprocket/status-map.js";
import { classifyDelhiveryCancel } from "../src/lib/shipping/providers/delhivery/index.js";
import { paymentProblem, type PaymentIntentRow } from "../src/services/payments/razorpayPayments.js";

test("SKU: product SKU wins; otherwise handle-size, sanitised and bounded", () => {
  assert.equal(deriveSku("TW-NAVY", "twill-navy", "32"), "TW-NAVY");
  assert.equal(deriveSku(null, "men's linen", "32"), "men-s-linen-32");
  assert.equal(deriveSku("  ", "a", "b"), "a-b");
  assert.ok(deriveSku(null, "x".repeat(80), "32").length <= 50);
});

test("package: weight with fallback, stacked dimensions, default box", () => {
  const dims = buildPackage([
    { quantity: 2, weightG: 400, lengthCm: 30, widthCm: 25, heightCm: 3 },
    { quantity: 1, weightG: 500, lengthCm: 32, widthCm: 20, heightCm: 4 },
  ]);
  assert.equal(dims.weightG, 1300);
  assert.deepEqual(dims.dimensionsCm, { length: 32, width: 25, height: 10 });
  assert.equal(dims.usedDefaultBox, false);

  const fallback = buildPackage([{ quantity: 2 }]);
  assert.equal(fallback.weightG, 1300); // 2 × 650 g
  assert.equal(fallback.usedFallbackWeight, true);
  assert.deepEqual(fallback.dimensionsCm, { length: 32, width: 26, height: 6 });
  assert.deepEqual(parseDimensions("30 x 20 x 5"), { length: 30, width: 20, height: 5 });
  assert.equal(parseDimensions("bad"), null);
});

test("Shiprocket status map + IST timestamps", () => {
  assert.equal(shiprocketTimeToIso("23 05 2023 11:43:52"), "2023-05-23T06:13:52.000Z");
  assert.equal(shiprocketTimeToIso("2022-07-19 11:37:00"), "2022-07-19T06:07:00.000Z");
  const delivered = normalizeShiprocketStatus({ awb: "A", code: 7, label: "DELIVERED", at: "2022-07-19 11:37:00", payload: {} });
  assert.deepEqual([delivered?.internalStatus, delivered?.rank], ["Delivered", 4]);
  const lost = normalizeShiprocketStatus({ awb: "A", code: 12, label: "LOST", at: "2022-07-19 11:37:00", payload: {} });
  assert.equal(lost?.rank, 0, "lost is recorded for a person, never auto-cancelled");
  assert.equal(normalizeShiprocketStatus({ awb: "A", code: 7, label: "x", at: undefined, payload: {} }), null, "no timestamp → rejected");
});

test("Delhivery cancel classification is unchanged from stopShipments.ts", () => {
  const fail = (message: string) => ({ ok: false, raw: {}, error: { message } });
  assert.equal(classifyDelhiveryCancel({ ok: true, raw: {} }, true).outcome, "cancelled");
  assert.equal(classifyDelhiveryCancel(fail("Shipment picked up"), true).outcome, "in_transit");
  assert.equal(classifyDelhiveryCancel(fail("already cancelled"), true).outcome, "cancelled");
  assert.equal(classifyDelhiveryCancel(fail("waybill not found"), true).outcome, "not_found");
  assert.equal(classifyDelhiveryCancel(fail("weird error"), true).outcome, "failed");
  assert.equal(classifyDelhiveryCancel(fail("weird error"), false).outcome, "not_found", "never-acknowledged row");
});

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
