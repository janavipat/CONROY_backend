import type { z } from "zod";
import { supabaseAdmin } from "../../lib/supabase.js";
import { ApiError } from "../../middleware/errors.js";
import { env } from "../../config/env.js";
import { resolveCart, persistOrder } from "../../lib/pricing.js";
import { computeDiscount } from "../../lib/offers.js";
import { isMissingColumnError } from "../../lib/dbCompat.js";
import { assertAvailable } from "../../lib/inventory.js";
import type { createOrderSchema } from "../../validators/schemas.js";

/**
 * Cash on Delivery checkout (POST /api/orders), out of the controller.
 *
 * Prices, titles, stock and the discount are resolved server-side — nothing
 * the browser sends about money is used. Saving the order queues its
 * Shiprocket order (persistOrder → confirmOrderFulfilment → shipment job).
 *
 * Idempotent per checkout attempt: the storefront sends an Idempotency-Key
 * header, stored as orders.checkout_key (unique). A repeated submit — double
 * click, refresh, network retry — returns the order already placed instead
 * of creating (and shipping) a second one.
 */

export type CheckoutInput = z.infer<typeof createOrderSchema>;

/** Accepted Idempotency-Key format: 16–100 URL-safe characters. */
export const CHECKOUT_KEY = /^[A-Za-z0-9_-]{16,100}$/;

export interface CheckoutResult {
  order: Record<string, unknown>;
  /** true when this request repeated an earlier one and nothing new was created. */
  replayed: boolean;
}

/** The order an earlier submit of this checkout attempt created, if any. */
async function orderForCheckoutKey(key: string): Promise<Record<string, unknown> | null> {
  const { data, error } = await supabaseAdmin
    .from("orders")
    .select("*, items:order_items(*)")
    .eq("checkout_key", key)
    .maybeSingle();
  if (error) {
    if (isMissingColumnError(error)) return null; // shipping-v4.sql not run yet
    throw new ApiError(500, error.message);
  }
  return (data as Record<string, unknown> | null) ?? null;
}

export async function placeCodOrder(input: CheckoutInput, checkoutKey?: string): Promise<CheckoutResult> {
  if (input.paymentMethod !== "cod" && !env.demoCheckoutAllowed) {
    throw new ApiError(400, "Online orders must be paid through checkout. Please try again or choose Cash on Delivery.");
  }
  if (checkoutKey !== undefined && !CHECKOUT_KEY.test(checkoutKey)) {
    throw new ApiError(400, "Invalid Idempotency-Key header.");
  }

  if (checkoutKey) {
    const earlier = await orderForCheckoutKey(checkoutKey);
    if (earlier) return { order: earlier, replayed: true };
  }

  const cart = await resolveCart(input.items);
  // A clear "only N left" before anything is saved; the reservation below
  // (persistOrder, reserveStock "strict") is what makes it race-proof.
  await assertAvailable(cart.lineItems);
  // Re-apply the active offer server-side (never trust a client-sent discount).
  const offer = await computeDiscount(cart.lineItems, cart.subtotal, input.code);

  try {
    const order = await persistOrder({
      email: input.email,
      fullName: input.fullName,
      phone: input.phone,
      shippingAddress: input.shippingAddress,
      shipAddress: input.shipAddress,
      // COD orders await collection on delivery; online (demo only) orders are paid.
      status: input.paymentMethod === "cod" ? "cod_pending" : "paid",
      cart,
      discount: offer.discount,
      offerCode: offer.code,
      checkoutKey: checkoutKey ?? null,
      reserveStock: "strict",
    });
    return { order, replayed: false };
  } catch (err) {
    // Two submits of the same attempt raced past the lookup: the unique key
    // let exactly one insert through — answer with that one.
    if (checkoutKey && err instanceof ApiError && (err.details as { code?: string } | undefined)?.code === "DUPLICATE_CHECKOUT") {
      const earlier = await orderForCheckoutKey(checkoutKey);
      if (earlier) return { order: earlier, replayed: true };
    }
    throw err;
  }
}
