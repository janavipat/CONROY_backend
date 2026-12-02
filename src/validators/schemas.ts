import { z } from "zod";

export const contactSchema = z.object({
  name: z.string().min(1, "Name is required").max(120),
  email: z.string().email("A valid email is required"),
  phone: z.string().max(40).optional().or(z.literal("")),
  subject: z.string().min(1, "Subject is required").max(160),
  message: z.string().min(10, "Message must be at least 10 characters").max(5000),
});

export const newsletterSchema = z.object({
  email: z.string().email("A valid email is required"),
});

export const orderItemSchema = z.object({
  productHandle: z.string().min(1),
  size: z.string().min(1),
  quantity: z.number().int().positive().max(99),
});

// Structured delivery address — courier APIs need individual fields, not a
// free-text block. Optional on the schema so older/other order-creation paths
// (e.g. admin-created orders) don't break; checkout always sends it.
export const shipAddressSchema = z.object({
  name: z.string().min(1).max(160),
  phone: z.string().min(6).max(20),
  line1: z.string().min(1).max(300),
  line2: z.string().max(300).optional().or(z.literal("")),
  city: z.string().min(1).max(120),
  state: z.string().min(1).max(120),
  pincode: z.string().regex(/^[0-9]{4,10}$/, "Enter a valid postal code"),
  country: z.string().max(80).optional(),
});

/**
 * An email address, or nothing at all. Mirrors the `emailField` used by the
 * auth schemas: a supplied value must be valid, an omitted or empty one is
 * accepted as-is rather than being defaulted to anything.
 */
export const optionalEmail = z.string().email("Enter a valid email address").optional().or(z.literal(""));

/**
 * Checkout's delivery address: as shipAddressSchema, but an Indian 6-digit PIN
 * code. Shiprocket (CONROY's only courier, domestic) rejects anything else.
 */
export const checkoutAddressSchema = shipAddressSchema.extend({
  pincode: z.string().trim().regex(/^[1-9][0-9]{5}$/, "Enter a valid 6-digit PIN code"),
});

/**
 * Required at checkout. Shiprocket will not create an order without a
 * billing email, so an order without one could never be shipped — it was
 * accepted, then failed at the courier, out of the customer's sight.
 */
export const checkoutEmail = z.string().trim().min(1, "Email is required for delivery updates").email("Enter a valid email address");

export const createOrderSchema = z.object({
  email: checkoutEmail,
  fullName: z.string().min(1).max(160).optional(),
  phone: z.string().max(40).optional(),
  shippingAddress: z.string().max(1000).optional(),
  // Required: the courier needs the structured fields, not the display string.
  shipAddress: checkoutAddressSchema,
  // No default: an order that doesn't say how it's paid is refused. "online"
  // is only honoured in demo mode — real online orders come from verified
  // Razorpay payments (POST /payments/razorpay/verify), never from here.
  paymentMethod: z.enum(["online", "cod"]),
  code: z.string().max(40).optional(),
  items: z.array(orderItemSchema).min(1, "An order needs at least one item"),
});

// Offers / discounts.
export const OFFER_TYPES = ["all_products", "product", "order_above", "code"] as const;

export const offerSchema = z
  .object({
    title: z.string().min(1, "Give the offer a name").max(160),
    type: z.enum(OFFER_TYPES),
    discountType: z.enum(["percent", "flat"]).default("percent"),
    discountValue: z.coerce.number().int().nonnegative("Discount must be 0 or more"),
    productHandle: z.string().max(160).optional().nullable(),
    minOrderAmount: z.coerce.number().int().nonnegative().optional().nullable(),
    code: z.string().max(40).optional().nullable(),
    active: z.boolean().default(false),
  })
  .superRefine((v, ctx) => {
    if (v.discountType === "percent" && v.discountValue > 100) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["discountValue"], message: "Percent can't exceed 100" });
    }
    if (v.type === "product" && !v.productHandle) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["productHandle"], message: "Pick a product" });
    }
    if (v.type === "order_above" && !v.minOrderAmount) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["minOrderAmount"], message: "Set a minimum order amount" });
    }
    if (v.type === "code" && !v.code?.trim()) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["code"], message: "Enter a coupon code" });
    }
  });
export type OfferInput = z.infer<typeof offerSchema>;

export const applyOfferSchema = z.object({
  items: z.array(orderItemSchema).min(1, "Cart is empty"),
  code: z.string().max(40).optional(),
});

// Order return / replacement. The client sends which order + items (handle,
// size, quantity) to return; the server snapshots authoritative titles/prices.
export const returnItemSchema = z.object({
  productHandle: z.string().min(1),
  size: z.string().min(1),
  quantity: z.number().int().positive().max(99),
});

export const createReturnSchema = z.object({
  orderId: z.string().uuid("A valid order id is required"),
  reason: z.string().min(1, "Please choose a reason").max(500),
  resolution: z.enum(["refund", "replacement"]).default("refund"),
  items: z.array(returnItemSchema).min(1, "Select at least one item to return"),
});

export const RETURN_STATUSES = [
  "requested",
  "approved",
  "rejected",
  "refunded",
  "replaced",
  "completed",
] as const;

export const updateReturnStatusSchema = z.object({
  status: z.enum(RETURN_STATUSES),
});

// Razorpay: create a payment order (client sends only handle/size/qty; the
// server computes the authoritative amount).
export const razorpayOrderSchema = z.object({
  items: z.array(orderItemSchema).min(1, "An order needs at least one item"),
  code: z.string().max(40).optional(),
  // Optional contact/delivery details, captured with the payment intent so a
  // payment confirmed by webhook (browser closed) still has its address. The
  // storefront sends them at verify instead, so they stay optional here; a
  // value that IS sent must still be valid.
  email: optionalEmail,
  fullName: z.string().min(1).max(160).optional(),
  phone: z.string().max(40).optional(),
  shippingAddress: z.string().max(1000).optional(),
  shipAddress: checkoutAddressSchema.optional(),
});

// Razorpay: verify a completed payment and place the order. Includes the same
// order fields as checkout plus the three values Razorpay Checkout returns.
export const razorpayVerifySchema = z.object({
  // Optional here: the order is built from the payment intent, which already
  // required them (razorpayOrderSchema). A value sent here must still be valid.
  email: optionalEmail,
  fullName: z.string().min(1).max(160).optional(),
  phone: z.string().max(40).optional(),
  shippingAddress: z.string().max(1000).optional(),
  shipAddress: shipAddressSchema.optional(),
  // Accepted for compatibility with the current frontend but IGNORED: the
  // order is built from the payment intent recorded when payment started.
  items: z.array(orderItemSchema).optional(),
  code: z.string().max(40).optional(),
  razorpayOrderId: z.string().min(1),
  razorpayPaymentId: z.string().min(1),
  razorpaySignature: z.string().min(1),
});

// Product review (rating + feedback + photos). Images are URLs already uploaded.
export const reviewSchema = z.object({
  author: z.string().min(1, "Please enter your name").max(80),
  rating: z.coerce.number().int().min(1, "Please pick a rating").max(5),
  title: z.string().max(120).optional().default(""),
  body: z.string().max(3000).optional().default(""),
  images: z.array(z.string().url()).max(6).default([]),
});
export type ReviewInput = z.infer<typeof reviewSchema>;

// Admin: create / update a product. Images are URLs (already uploaded to storage).
// No field here is required: an admin can save a partial product and fill the
// rest in later. The columns behind them are still NOT NULL, so the defaults
// are empty strings and 0 rather than null — see the controller, which clamps
// price and derives a handle when there's no title to slugify.
export const adminProductSchema = z.object({
  title: z.string().max(160).optional().default(""),
  handle: z.string().max(160).optional(),
  tagline: z.string().max(300).optional().default(""),
  description: z.string().max(4000).optional().default(""),
  color: z.string().max(40).default(""),
  fit: z.string().max(60).optional().default(""),
  // Taxonomy. Kept as free strings rather than enums on purpose: a CHECK or
  // z.enum here would reject the two products whose fit is still the legacy
  // "Vintage Collection", so an admin couldn't open and save them — and it
  // would need another migration the first time a T-shirt fit is added. The
  // admin form offers the correct options per category; this layer only
  // guarantees the fields survive the round trip.
  productType: z.string().max(60).default("Jeans"),
  category: z.string().max(60).default("Denim"),
  /** Filterable colour bucket. `color` remains the display name. */
  standardColor: z.string().max(40).nullable().optional(),
  // Merchandising rails — admin-controlled, never derived from created_at or
  // sales volume.
  isNewIn: z.boolean().default(false),
  newInOrder: z.coerce.number().int().nonnegative().nullable().optional(),
  isBestSeller: z.boolean().default(false),
  bestSellerOrder: z.coerce.number().int().nonnegative().nullable().optional(),
  // Accepts missing, null, "" or a float — anything the form can produce. The
  // controller rounds and clamps to >= 0 so the price CHECK constraint can't be
  // violated by a value that got this far.
  price: z.coerce.number().optional().default(0),
  // The struck-through "was" price (MRP). Null clears it; the column has always
  // existed and been read by the catalog API, it just had no way to be set.
  compareAtPrice: z.coerce.number().nullable().optional(),
  currency: z.string().max(8).default("INR"),
  stock: z.coerce.number().int().nonnegative().default(0),
  sku: z.string().max(80).optional().default(""),
  status: z.enum(["active", "draft", "archived"]).default("active"),
  sizes: z.array(z.string().max(12)).default([]),
  // Collection membership, chosen by the admin on the product form. Optional
  // on purpose: `undefined` means "leave membership alone", so a caller that
  // doesn't know about collections can't wipe a product out of them. An empty
  // array does clear them — that's the admin unticking every box.
  collections: z.array(z.string().min(1).max(160)).optional(),
  details: z.array(z.string().max(300)).default([]),
  badge: z.string().max(40).nullable().optional(),
  images: z
    .array(z.object({ src: z.string().url(), alt: z.string().max(200).optional().default("") }))
    .default([]),
  // Shipping. weightG is the product's own weight in grams — required before
  // it can ship: a shipment is never booked with a guessed weight. The parcel's
  // dimensions come from the configured packaging (SHIPPING_PACKAGING), not
  // from per-product sizes. isShippable defaults true (every product is physical).
  weightG: z.coerce.number().int().nonnegative().nullable().optional(),
  lengthCm: z.coerce.number().nonnegative().nullable().optional(),
  widthCm: z.coerce.number().nonnegative().nullable().optional(),
  heightCm: z.coerce.number().nonnegative().nullable().optional(),
  isShippable: z.boolean().default(true),
});
export type AdminProductInput = z.infer<typeof adminProductSchema>;

// Admin: create / update a collection.
export const adminCollectionSchema = z.object({
  title: z.string().min(1, "Title is required").max(160),
  handle: z.string().max(160).optional(),
  subtitle: z.string().max(300).optional().default(""),
  description: z.string().max(4000).optional().default(""),
  image: z.string().url().optional().or(z.literal("")).default(""),
});
export type AdminCollectionInput = z.infer<typeof adminCollectionSchema>;

// Admin: set the products belonging to a collection (ordered handles).
export const collectionProductsSchema = z.object({
  productHandles: z.array(z.string().min(1)).default([]),
});

// Admin: update inventory fields for a product.
export const inventoryUpdateSchema = z.object({
  stock: z.coerce.number().int().nonnegative().optional(),
  sku: z.string().max(80).optional().nullable(),
  status: z.enum(["active", "draft", "archived"]).optional(),
});

// Email + password auth. Phone is still required at signup — it's the
// account's identity in the DB (orders/addresses/admin all key off it) —
// but it's just a stored field now, not part of authentication. Sign-in is
// email + password only, no phone involved at all.
export const registerSchema = z.object({
  email: z.string().email("A valid email is required"),
  password: z.string().min(6, "Password must be at least 6 characters"),
  fullName: z.string().trim().min(1, "Please enter your name").max(120),
  phone: z.string().trim().regex(/^\+?[0-9\s-]{8,16}$/, "Enter a valid phone number"),
});

export const loginSchema = z.object({
  email: z.string().email("A valid email is required"),
  password: z.string().min(1, "Please enter your password"),
});

// Phone OTP — accepts a 10-digit local number or a full E.164 (+CC…) number.
// `phone` is required for both signin and signup again — phone (via
// WhatsApp) is the authentication method. `email` stays as an optional field
// (used only for the welcome email on signup, unrelated to auth) rather than
// being removed, in case anything still passes it through.
//
// Email-only sign-in (phone optional, email required) is commented out —
// see the superRefine below and auth.controller.ts's startPhoneOtp/
// verifyPhoneOtp for the matching change. Restore both together.
const phoneField = z
  .string()
  .trim()
  .regex(/^\+?[0-9\s-]{8,16}$/, "Enter a valid phone number");
const emailField = z.string().email().optional().or(z.literal(""));

export const phoneStartSchema = z.object({
  phone: phoneField,
  // "signin" (must already have an account) or "signup" (must be a new number).
  mode: z.enum(["signin", "signup"]).default("signin"),
  email: emailField,
});
// .superRefine((v, ctx) => {
//   if (v.mode === "signin" && !v.email) {
//     ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["email"], message: "Enter your email to sign in" });
//   }
// });

export const phoneVerifySchema = z.object({
  phone: phoneField,
  code: z.string().trim().regex(/^[0-9]{4,8}$/, "Enter the code sent to your phone"),
  mode: z.enum(["signin", "signup"]).default("signin"),
  // Full name is required to create an account (signup).
  fullName: z.string().trim().min(1).max(120).optional(),
  email: emailField,
});
// .superRefine((v, ctx) => {
//   if (v.mode === "signin" && !v.email) {
//     ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["email"], message: "Enter your email to sign in" });
//   }
// });

// Update the signed-in customer's display name.
export const updateNameSchema = z.object({
  phone: z.string().trim().min(8),
  name: z.string().trim().min(1, "Please enter your name").max(120),
});

export type ContactInput = z.infer<typeof contactSchema>;
export type NewsletterInput = z.infer<typeof newsletterSchema>;
export type CreateOrderInput = z.infer<typeof createOrderSchema>;

/** Delivery lifecycle states an order moves through. */
export const FULFILLMENT_STATUSES = [
  "Pending",
  "Confirmed",
  "Processing",
  "Packed",
  // From here on, statuses are driven by courier events (see
  // lib/shipping/providers/shiprocket/status-map.ts) rather than set directly.
  "Manifested",
  "Shipped",
  "Out For Delivery",
  "Delivered",
  "Attempt Failed",
  "Returning",
  "Returned",
  "Cancelled",
] as const;

/**
 * States a customer may still cancel from.
 *
 * "Manifested" belongs here. Checkout enqueues a shipment and fires it
 * immediately, so an order is manifested within seconds of being placed —
 * which left this list describing a window that had already closed by the time
 * anyone could act, and every real order answering 409 "can no longer be
 * cancelled". Manifested means a waybill exists, not that the parcel has been
 * collected: Shiprocket accepts cancellation at this stage and the provider
 * already implements it.
 *
 * The line is drawn at the courier taking possession. From "Shipped" onward
 * the parcel is in transit and cancellation is genuinely refused.
 */
export const CANCELLABLE_STATUSES = [
  "Pending",
  "Confirmed",
  "Processing",
  // Packed sits before Manifested in the lifecycle above, so leaving it out
  // while allowing Manifested would refuse an order that is demonstrably
  // earlier and still on the shelf.
  "Packed",
  "Manifested",
] as const;

export const REFUND_STATUSES = [
  "None",
  "Initiated",
  "Processing",
  "Completed",
  "Failed",
] as const;

/**
 * Customer-initiated cancellation. `phone` identifies the requester — the same
 * ownership model the order-history endpoint already uses.
 */
export const cancelOrderSchema = z.object({
  reason: z.string().min(1, "A cancellation reason is required").max(160),
  customReason: z.string().max(500).optional().or(z.literal("")),
  phone: z.string().min(6, "A phone number is required").max(20),
});

