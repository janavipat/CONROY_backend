import type { Request, Response } from "express";
import { assertAvailable } from "../lib/inventory.js";
import { ApiError } from "../middleware/errors.js";
import { resolveCart } from "../lib/pricing.js";
import { computeDiscount } from "../lib/offers.js";
import {
  razorpayConfigured,
  createRazorpayOrder,
  verifyRazorpaySignature,
  verifyRazorpayWebhookSignature,
} from "../lib/razorpay.js";
import { env } from "../config/env.js";
import { razorpayOrderSchema, razorpayVerifySchema } from "../validators/schemas.js";
import {
  confirmRazorpayPayment,
  createPaymentIntent,
  recordPaymentFailed,
} from "../services/payments/razorpayPayments.js";

/**
 * POST /api/payments/razorpay/order
 * Creates a Razorpay order for the current cart and records a payment intent
 * holding the server-priced cart and exact amount. Verification later uses
 * that record — never what the browser sends — to decide what was bought.
 *
 * When Razorpay keys aren't configured, responds with { mock: true }. The
 * frontend's demo fallback (POST /orders as "online") is refused unless
 * PAYMENTS_ALLOW_DEMO_CHECKOUT=true, which production forbids.
 */
export async function createPaymentOrder(req: Request, res: Response) {
  const input = razorpayOrderSchema.parse(req.body);
  const cart = await resolveCart(input.items);
  // Out of stock is refused BEFORE the customer pays, not after.
  await assertAvailable(cart.lineItems);

  if (cart.subtotal <= 0) throw new ApiError(400, "Order total must be greater than zero.");

  // Apply the active offer server-side; charge the net amount.
  const offer = await computeDiscount(cart.lineItems, cart.subtotal, input.code);
  const payable = Math.max(0, cart.subtotal - offer.discount);

  if (!razorpayConfigured) {
    return res.json({
      ok: true,
      mock: true,
      amount: payable * 100,
      currency: cart.currency,
      discount: offer.discount,
      message: "Razorpay not configured — demo checkout.",
    });
  }

  const receipt = `conroy_${Date.now()}`;
  const order = await createRazorpayOrder(payable, cart.currency, receipt);

  // If this fails the Razorpay order id is never returned, so nothing can be
  // paid against an order we couldn't record.
  await createPaymentIntent({
    razorpayOrderId: order.id,
    amountPaise: order.amount,
    currency: order.currency,
    cart,
    discount: offer.discount,
    offerCode: offer.code ?? null,
    contact: {
      email: input.email || null,
      fullName: input.fullName ?? null,
      phone: input.phone ?? null,
      shippingAddress: input.shippingAddress ?? null,
      shipAddress: input.shipAddress ?? null,
    },
  });

  res.json({
    ok: true,
    mock: false,
    keyId: env.RAZORPAY_KEY_ID,
    orderId: order.id,
    amount: order.amount,
    currency: order.currency,
    discount: offer.discount,
  });
}

/**
 * POST /api/payments/razorpay/verify
 * Checks the checkout signature, then hands over to confirmRazorpayPayment,
 * which asks Razorpay whether the payment was captured for the stored amount
 * and creates the order exactly once. Any `items` in the body are ignored.
 */
export async function verifyPayment(req: Request, res: Response) {
  const input = razorpayVerifySchema.parse(req.body);

  if (!razorpayConfigured) {
    throw new ApiError(400, "Razorpay is not configured on the server.");
  }

  const valid = verifyRazorpaySignature({
    razorpayOrderId: input.razorpayOrderId,
    razorpayPaymentId: input.razorpayPaymentId,
    razorpaySignature: input.razorpaySignature,
  });
  if (!valid) throw new ApiError(400, "Payment verification failed. Signature mismatch.");

  const result = await confirmRazorpayPayment({
    razorpayOrderId: input.razorpayOrderId,
    razorpayPaymentId: input.razorpayPaymentId,
    contactFallback: {
      email: input.email || null,
      fullName: input.fullName ?? null,
      phone: input.phone ?? null,
      shippingAddress: input.shippingAddress ?? null,
      shipAddress: input.shipAddress ?? null,
    },
    source: "verify",
  });

  res.status(result.idempotent ? 200 : 201).json({
    ok: true,
    idempotent: result.idempotent,
    message: result.idempotent ? "Payment already verified." : "Payment verified and order placed.",
    data: result.order,
  });
}

interface RazorpayWebhookBody {
  event?: string;
  payload?: {
    payment?: { entity?: { id?: string; order_id?: string; error_description?: string } };
  };
}

/**
 * POST /api/webhooks/razorpay
 * Backstop for a payment whose browser callback never arrived. Signed with
 * RAZORPAY_WEBHOOK_SECRET over the raw body. Retries are harmless: the
 * confirmation is idempotent. Transient states answer 503 so Razorpay retries.
 */
export async function razorpayWebhook(req: Request, res: Response) {
  const signature = req.header("x-razorpay-signature");
  if (!verifyRazorpayWebhookSignature(req.rawBody, signature)) {
    res.status(400).json({ ok: false, error: "Invalid signature." });
    return;
  }

  const body = req.body as RazorpayWebhookBody;
  const entity = body.payload?.payment?.entity;
  const paymentId = entity?.id;
  const razorpayOrderId = entity?.order_id;

  if (!paymentId || !razorpayOrderId) {
    res.status(200).json({ ok: true, note: "ignored: no payment entity" });
    return;
  }

  try {
    if (body.event === "payment.captured" || body.event === "order.paid") {
      const result = await confirmRazorpayPayment({ razorpayOrderId, razorpayPaymentId: paymentId, source: "webhook" });
      res.status(200).json({ ok: true, orderId: result.order.id, idempotent: result.idempotent });
      return;
    }
    if (body.event === "payment.failed") {
      await recordPaymentFailed(razorpayOrderId, entity?.error_description ?? "payment.failed");
      res.status(200).json({ ok: true });
      return;
    }
    res.status(200).json({ ok: true, note: `ignored event ${body.event}` });
  } catch (err) {
    const status = err instanceof ApiError ? err.status : 500;
    // 404 = not one of ours (e.g. created before intents existed): acknowledge.
    if (status === 404) {
      res.status(200).json({ ok: true, note: "unknown payment order" });
      return;
    }
    // 400 = verified wrong (mismatch/failed): acknowledge, it's recorded on the intent.
    if (status === 400) {
      res.status(200).json({ ok: true, note: (err as Error).message });
      return;
    }
    // 409/5xx = try again later.
    console.warn("Razorpay webhook will be retried:", err instanceof Error ? err.message : err);
    res.status(503).json({ ok: false, retry: true });
  }
}
