import { supabaseAdmin } from "./supabase.js";
import { ApiError } from "../middleware/errors.js";
import { enqueueCreateShipmentJob, fireShipmentJobNow } from "../services/shipping/jobs.js";
import { notifyOrderEvent } from "./orderNotifications.js";
import { writeWithOptionalColumns, isMissingColumnError } from "./dbCompat.js";
import { reserveOrderStock, shortfallMessage, type StockShortfall } from "./inventory.js";
import { deriveSku } from "./shipping/package.js";
import { defaultProviderName, rowProviderName } from "./shipping/registry.js";
import type { ProviderName } from "./shipping/provider.js";

/**
 * How long checkout will wait for the courier before handing the shipment
 * back to the retry queue. Comfortably above a normal manifest (a few
 * seconds) and well inside the platform request budget.
 */
const CHECKOUT_SHIPMENT_WAIT_MS = 10_000;

/**
 * The saving on a product, as a whole percentage of its original price.
 *
 * Lives here rather than in a template so every surface — product grids, the
 * PDP, quick view, search — shows the same figure derived from the same two
 * numbers, and a change to how CONROY expresses a discount happens once.
 *
 * Returns undefined unless there is a real saving: no MRP, an MRP at or below
 * the selling price, or anything non-finite yields no badge rather than "0%
 * Off" or a negative.
 */
export function discountPercent(
  price: unknown,
  compareAtPrice: unknown,
): number | undefined {
  const now = Number(price);
  const was = Number(compareAtPrice);
  if (!Number.isFinite(now) || !Number.isFinite(was)) return undefined;
  if (was <= 0 || was <= now) return undefined;
  const pct = Math.round(((was - now) / was) * 100);
  return pct > 0 ? pct : undefined;
}

export interface OrderLineItem {
  product_handle: string;
  title: string;
  size: string;
  fit: string;
  price: number;
  quantity: number;
  /**
   * Courier SKU, snapshotted when the order is placed: the product's own SKU
   * if it has one, otherwise "<handle>-<size>". Optional column (shipping-v2.sql).
   */
  sku?: string;
}

export interface ResolvedCart {
  lineItems: OrderLineItem[];
  subtotal: number;
  currency: string;
}

interface CartInput {
  productHandle: string;
  size: string;
  quantity: number;
}

/**
 * Resolves cart items against authoritative product data in Supabase and
 * computes the subtotal. Prices, titles and fit are ALWAYS taken from the DB —
 * the client only supplies handle/size/quantity so it can never tamper with
 * what is charged.
 */
export async function resolveCart(items: CartInput[]): Promise<ResolvedCart> {
  const handles = [...new Set(items.map((i) => i.productHandle))];
  const { data: products, error } = await supabaseAdmin
    .from("products")
    .select("handle, title, fit, price, currency, sizes, sku")
    .in("handle", handles);
  if (error) throw new ApiError(500, error.message);

  const byHandle = new Map((products ?? []).map((p) => [p.handle as string, p]));

  const lineItems: OrderLineItem[] = items.map((item) => {
    const product = byHandle.get(item.productHandle);
    if (!product) throw new ApiError(400, `Unknown product: ${item.productHandle}`);
    if (!(product.sizes as string[]).includes(item.size)) {
      throw new ApiError(400, `Size ${item.size} is unavailable for ${product.title}`);
    }
    return {
      product_handle: item.productHandle,
      title: product.title as string,
      size: item.size,
      fit: product.fit as string,
      price: product.price as number,
      quantity: item.quantity,
      sku: deriveSku(product.sku as string | null | undefined, item.productHandle, item.size),
    };
  });

  const currency = (products?.[0]?.currency as string) ?? "INR";
  const subtotal = lineItems.reduce((sum, li) => sum + li.price * li.quantity, 0);

  return { lineItems, subtotal, currency };
}

/**
 * Persists an order header + line items. Used by both COD checkout and the
 * post-payment Razorpay verification path. Rolls back the header if the item
 * insert fails.
 *
 * Payment references (Razorpay order/payment id) are stored best-effort in a
 * separate update so the core insert never depends on the payment columns
 * existing — the flow keeps working even before payments.sql has been run.
 */
/**
 * Structured delivery address, as collected by the checkout form. Courier
 * APIs (Shiprocket) need these as individual fields — `shippingAddress` is
 * kept purely as the human-readable display string, never reverse-parsed.
 */
export interface ShipAddress {
  name: string;
  phone: string;
  line1: string;
  line2?: string | null;
  city: string;
  state: string;
  pincode: string;
  country?: string;
}

export async function persistOrder(params: {
  /** Blank when the shopper chose not to give one. Never substituted. */
  email?: string | null;
  fullName?: string | null;
  phone?: string | null;
  shippingAddress?: string | null;
  shipAddress?: ShipAddress | null;
  status: string;
  cart: ResolvedCart;
  discount?: number;
  offerCode?: string | null;
  /** The storefront's Idempotency-Key for this checkout attempt (shipping-v4.sql). */
  checkoutKey?: string | null;
  /**
   * Take the order's units out of stock (inventory-v2.sql) before it is
   * fulfilled. "strict" (COD): a shortfall deletes the just-saved order and
   * refuses it (409). "flag" (prepaid — the money is already captured): the
   * order is kept but not sent for fulfilment; the caller records it.
   */
  reserveStock?: "strict" | "flag";
  payment?: {
    provider: string;
    razorpay_order_id?: string;
    razorpay_payment_id?: string;
  } | null;
  /**
   * "await" (default): queue the shipment and wait for it up to a bound, then
   * send the confirmation. "defer": do neither — the caller runs
   * confirmOrderFulfilment() once it has finished its own bookkeeping (the
   * payment path does, so its idempotency claim isn't held during the wait).
   */
  fulfilment?: "await" | "defer";
  /** Overrides the bounded wait for the courier (ms). */
  shipmentWaitMs?: number;
}) {
  const { cart } = params;

  const insertOrder = (withKey: boolean) => supabaseAdmin
    .from("orders")
    .insert({
      ...(withKey && params.checkoutKey ? { checkout_key: params.checkoutKey } : {}),
      /*
       * orders.email is NOT NULL, so an absent address is stored as an empty
       * string rather than a placeholder — nothing downstream treats it as an
       * identifier, and a fake address would be worse than none.
       */
      email: params.email ?? "",
      full_name: params.fullName ?? null,
      phone: params.phone ?? null,
      shipping_address: params.shippingAddress ?? null,
      subtotal: cart.subtotal,
      currency: cart.currency,
      status: params.status,
      /*
       * Payment references go in with the order itself, not in a later
       * best-effort update: the unique index on razorpay_payment_id
       * (payments-hardening.sql) is what makes a replayed verification unable
       * to create a second order, and it can only do that at insert time.
       */
      ...(params.payment
        ? {
            payment_provider: params.payment.provider,
            razorpay_order_id: params.payment.razorpay_order_id ?? null,
            razorpay_payment_id: params.payment.razorpay_payment_id ?? null,
          }
        : {}),
    })
    .select()
    .single();
  let { data: order, error: oErr } = await insertOrder(true);
  // checkout_key needs shipping-v4.sql; before it runs, place the order without it.
  if (oErr && params.checkoutKey && isMissingColumnError(oErr)) ({ data: order, error: oErr } = await insertOrder(false));
  if (oErr) {
    // 23505 on checkout_key: this checkout attempt already placed an order.
    if (oErr.code === "23505" && /checkout_key/.test(oErr.message ?? "")) {
      throw new ApiError(409, "This order has already been placed.", { code: "DUPLICATE_CHECKOUT" });
    }
    // 23505: this payment already produced an order (see confirmRazorpayPayment).
    if (oErr.code === "23505") throw new ApiError(409, "This payment has already been used for an order.", { code: "DUPLICATE_PAYMENT" });
    throw new ApiError(500, oErr.message);
  }

  const { error: iErr } = await writeWithOptionalColumns(
    cart.lineItems.map((li) => ({ ...li, order_id: order.id as string }) as Record<string, unknown>),
    ["sku"],
    (rows) => supabaseAdmin.from("order_items").insert(rows),
  );
  if (iErr) {
    await supabaseAdmin.from("orders").delete().eq("id", order.id);
    throw new ApiError(500, iErr.message);
  }

  // Best-effort: store the structured address. Ignored if shipping.sql not run
  // — checkout must keep working even before the migration is applied.
  let shipFields: Record<string, unknown> = {};
  if (params.shipAddress) {
    const a = params.shipAddress;
    shipFields = {
      ship_name: a.name,
      ship_phone: a.phone,
      ship_line1: a.line1,
      ship_line2: a.line2 || null,
      ship_city: a.city,
      ship_state: a.state,
      ship_pincode: a.pincode,
      ship_country: a.country || "India",
    };
    const { error: shipErr } = await supabaseAdmin.from("orders").update(shipFields).eq("id", order.id);
    if (shipErr) {
      console.warn("Structured address not stored (run shipping.sql):", shipErr.message);
      shipFields = {};
    }
  }

  // Best-effort: store the discount + coupon. Ignored if offers.sql not run.
  let discount = 0;
  if (params.discount && params.discount > 0) {
    discount = params.discount;
    const { error: dErr } = await supabaseAdmin
      .from("orders")
      .update({ discount, offer_code: params.offerCode ?? null })
      .eq("id", order.id);
    if (dErr) {
      console.warn("Discount not stored (run offers.sql):", dErr.message);
      discount = 0;
    }
  }

  let stockShortfall: StockShortfall[] | undefined;
  if (params.reserveStock) {
    const reserved = await reserveOrderStock(order.id as string);
    if (!reserved.ok) {
      if (params.reserveStock === "strict") {
        await supabaseAdmin.from("orders").delete().eq("id", order.id);
        const titles = new Map(cart.lineItems.map((li) => [li.product_handle, li.title]));
        throw new ApiError(409, shortfallMessage(reserved.shortfall, titles), { code: "OUT_OF_STOCK", shortfall: reserved.shortfall });
      }
      stockShortfall = reserved.shortfall;
    }
  }

  if (!stockShortfall && params.fulfilment !== "defer" && (params.status === "paid" || params.status === "cod_pending")) {
    await confirmOrderFulfilment(
      {
        id: order.id as string,
        phone: params.phone ?? null,
        full_name: params.fullName ?? null,
        subtotal: cart.subtotal,
        discount,
        currency: cart.currency,
      },
      params.shipmentWaitMs,
    );
  }

  return { ...order, ...shipFields, discount, offer_code: params.offerCode ?? null, items: cart.lineItems, ...(stockShortfall ? { stockShortfall } : {}) };
}

/**
 * What happens once an order is confirmed (COD placed, or payment verified):
 * queue the courier booking and give it a bounded head start, then tell the
 * customer.
 *
 * The attempt is awaited up to a bound rather than left to run loose. Not
 * awaiting it at all is what stranded orders in practice: once the response is
 * sent the platform freezes the function, so the courier call died part-way
 * and the job sat at 'running' with nothing recording a result. The bound
 * keeps a slow courier from holding the request open; if it expires the job
 * stays queued and the cron/drain retries it — never lost, only delayed.
 *
 * The WhatsApp confirmation is deliberately not awaited.
 */
export async function confirmOrderFulfilment(
  order: { id: string; phone: string | null; full_name: string | null; subtotal: number; discount: number; currency: string },
  waitMs = CHECKOUT_SHIPMENT_WAIT_MS,
): Promise<void> {
  await enqueueCreateShipmentJob(order.id);
  await Promise.race([
    fireShipmentJobNow(order.id),
    new Promise((resolve) => setTimeout(resolve, waitMs)),
  ]);
  // Delhivery orders are confirmed here, as production always did. A
  // Shiprocket order is confirmed only once Shiprocket has accepted it
  // (createShipment.ts → finalizeOrderCreated / finalizeBooking), so a
  // refused Shiprocket order never tells the customer it is confirmed.
  if ((await shipmentProviderFor(order.id)) === "shiprocket") return;
  void notifyOrderEvent("order_confirmed", order);
}

/**
 * The courier this order's shipment is (or will be) booked with: the row's
 * recorded provider, else the default for new shipments. Never throws — on a
 * read error it falls back to the default.
 */
export async function shipmentProviderFor(orderId: string): Promise<ProviderName> {
  try {
    const { data } = await supabaseAdmin.from("shipments").select("provider").eq("order_id", orderId).maybeSingle();
    if (data?.provider) return rowProviderName(data);
  } catch {
    /* fall through to the default */
  }
  return defaultProviderName();
}
