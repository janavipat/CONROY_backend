import dotenv from "dotenv";
import { z } from "zod";

// `.env` is committed (existing project convention). `.env.local` is
// gitignored and, if present, overrides it — for secrets that must never
// land in git history (e.g. the Delhivery API token: production-only,
// server-side-only, never to be committed).
dotenv.config();
dotenv.config({ path: ".env.local", override: true });

/** Validates and exposes a typed, fail-fast view of the environment. */
/**
 * Courier for NEW shipments when SHIPPING_PROVIDER_DEFAULT is unset. The
 * target is "shiprocket"; it stays "delhivery" until Shiprocket is operational
 * in production (see SHIPPING_PROVIDER_DEFAULT below and docs/SHIPPING.md).
 */
export const LAUNCH_DEFAULT_SHIPPING_PROVIDER: "delhivery" | "shiprocket" = "delhivery";

const EnvSchema = z.object({
  // Supabase is optional so the server can boot in OTP mock mode before keys
  // are configured. Catalog/orders/real-auth require these to be set.
  SUPABASE_URL: z.string().default(""),
  SUPABASE_ANON_KEY: z.string().default(""),
  SUPABASE_SERVICE_ROLE_KEY: z.string().default(""),

  PORT: z.coerce.number().default(4000),
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  CORS_ORIGINS: z.string().default("http://localhost:3000"),

  // Phone OTP. In mock mode no real SMS is sent and OTP_TEST_CODE is accepted,
  // so the full login flow can be built/tested before a Supabase SMS provider
  // (Twilio/MSG91 + DLT) is configured.
  OTP_MOCK: z.string().default("true"),
  OTP_TEST_CODE: z.string().default("123456"),
  // Default country code applied to bare local numbers (India).
  OTP_DEFAULT_COUNTRY_CODE: z.string().default("+91"),
  // The OTP channel. "whatsapp" (CONROY's required channel): if WhatsApp is
  // not fully configured, sending FAILS LOUDLY — it never silently falls back
  // to SMS. "sms" is an explicit opt-in to Twilio / Supabase phone auth.
  OTP_CHANNEL: z.enum(["whatsapp", "sms"]).default("whatsapp"),
  // How long a code stays valid. Keep it equal to (or above) the expiry the
  // approved WhatsApp authentication template states to the customer.
  OTP_TTL_MINUTES: z.coerce.number().int().min(1).max(15).default(5),

  // WhatsApp Cloud API (OTP via WhatsApp — no SMS, so no India DLT needed).
  // ACCESS_TOKEN is SECRET — server-side only. Free for ~1,000 conversations/mo.
  WHATSAPP_ACCESS_TOKEN: z.string().default(""),
  WHATSAPP_PHONE_NUMBER_ID: z.string().default(""),
  WHATSAPP_TEMPLATE_NAME: z.string().default(""),
  WHATSAPP_TEMPLATE_LANG: z.string().default("en_US"),
  WHATSAPP_OTP_BUTTON: z.string().default("true"),
  // Delivery-status webhook (Meta app → Webhooks → "messages" field):
  // VERIFY_TOKEN answers Meta's subscription challenge; APP_SECRET verifies the
  // X-Hub-Signature-256 of every delivery. Without both, the endpoint refuses.
  WHATSAPP_WEBHOOK_VERIFY_TOKEN: z.string().default(""),
  WHATSAPP_APP_SECRET: z.string().default(""),

  // WhatsApp order/refund lifecycle notifications ("utility" templates, sent
  // from the same number as OTP). Each template name is overridable so a
  // rename in WhatsApp Manager is a config change, not a code change.
  // Set WHATSAPP_NOTIFY_ENABLED=false to silence every lifecycle message
  // without unsetting the shared credentials that OTP also depends on.
  WHATSAPP_NOTIFY_ENABLED: z.string().default("true"),
  // Language of the notification templates. Empty → falls back to
  // WHATSAPP_TEMPLATE_LANG. Must match Meta exactly ("en" ≠ "en_US").
  WHATSAPP_NOTIFY_LANG: z.string().default(""),
  // The WhatsApp Business Account id (WhatsApp Manager → Account tools).
  // Only needed by GET /api/admin/whatsapp/templates, which reads the live
  // templates back from Meta to verify names and variable counts.
  WHATSAPP_BUSINESS_ACCOUNT_ID: z.string().default(""),
  WHATSAPP_TPL_ORDER_CONFIRMED: z.string().default("conroy_order_confirmed"),
  WHATSAPP_TPL_ORDER_SHIPPED: z.string().default("conroy_order_shipped"),
  WHATSAPP_TPL_ORDER_OUT_FOR_DELIVERY: z.string().default("conroy_order_out_for_delivery"),
  WHATSAPP_TPL_ORDER_DELIVERED: z.string().default("conroy_order_delivered"),
  WHATSAPP_TPL_ORDER_CANCELLED: z.string().default("conroy_order_cancelled"),
  WHATSAPP_TPL_REFUND_INITIATED: z.string().default("conroy_refund_initiated"),
  WHATSAPP_TPL_REFUND_COMPLETED: z.string().default("conroy_refund_completed"),
  // Shiprocket tracking moments. No template has been approved for these yet,
  // so they default to empty: recorded under simulation, never sent live.
  // Set the approved template's name here once Meta approves one.
  WHATSAPP_TPL_SHIPMENT_CREATED: z.string().default(""),
  WHATSAPP_TPL_ORDER_PICKED_UP: z.string().default(""),
  WHATSAPP_TPL_ORDER_IN_TRANSIT: z.string().default(""),
  WHATSAPP_TPL_ORDER_DELIVERY_EXCEPTION: z.string().default(""),

  // Twilio (OTP SMS provider, sent directly from the backend). Auth token is
  // SECRET — server-side only. TWILIO_FROM must be a Twilio-owned number (or use
  // a Messaging Service SID); a personal mobile number can't be a sender.
  TWILIO_ACCOUNT_SID: z.string().default(""),
  TWILIO_AUTH_TOKEN: z.string().default(""),
  TWILIO_FROM: z.string().default(""),
  TWILIO_MESSAGING_SERVICE_SID: z.string().default(""),


  // Razorpay (online payments). Both keys are needed for live checkout; unset →
  // the storefront falls back to free demo checkout. KEY_SECRET is SECRET —
  // server-side only (never expose it to the frontend). KEY_ID is public.
  // Trimmed: a trailing newline pasted into a dashboard silently breaks the
  // HMAC signature check while Basic auth keeps working (see staging 6a3b543).
  RAZORPAY_KEY_ID: z.string().trim().default(""),
  RAZORPAY_KEY_SECRET: z.string().trim().default(""),
  // Razorpay Dashboard → Webhooks → secret. Verifies X-Razorpay-Signature on
  // POST /api/webhooks/razorpay. Unset → the webhook rejects every call.
  RAZORPAY_WEBHOOK_SECRET: z.string().trim().default(""),
  // Lets POST /api/orders record an "online" order WITHOUT a payment. Only for
  // local demos with no Razorpay keys; never enable in production.
  PAYMENTS_ALLOW_DEMO_CHECKOUT: z.enum(["true", "false"]).default("false"),

  // Signed customer sessions (issued on OTP verification). At least 32
  // characters; required in production when CUSTOMER_AUTH_MODE=enforce.
  CUSTOMER_SESSION_SECRET: z.string().trim().default(""),
  CUSTOMER_SESSION_TTL_DAYS: z.coerce.number().int().positive().default(30),
  // Staged rollout of customer authentication on the order, return, address,
  // profile and checkout endpoints:
  //   off     — legacy: identity is whatever phone the request carries
  //   soft    — DEFAULT. A valid signed session is honoured and its phone
  //             wins; a request without one works as before (so the current
  //             frontend keeps working). A signed session that is tampered
  //             or expired is rejected.
  //   enforce — a valid signed session is required (final state)
  CUSTOMER_AUTH_MODE: z.enum(["off", "soft", "enforce"]).default("soft"),

  // SMTP (welcome/transactional email). Unset → emails are logged, not sent.
  SMTP_HOST: z.string().default(""),
  SMTP_PORT: z.coerce.number().default(587),
  SMTP_USER: z.string().default(""),
  SMTP_PASS: z.string().default(""),
  SMTP_FROM: z.string().default(""),

  // Firebase (send email via the "Trigger Email" Firestore extension, instead
  // of SMTP directly). All three come from a service account key — Firebase
  // console → Project settings → Service accounts → Generate new private key.
  FIREBASE_PROJECT_ID: z.string().default(""),
  FIREBASE_CLIENT_EMAIL: z.string().default(""),
  FIREBASE_PRIVATE_KEY: z.string().default(""),
  // Firestore collection the Trigger Email extension watches (its default is "mail").
  FIREBASE_MAIL_COLLECTION: z.string().default("mail"),

  // Admin panel key. Required as `x-admin-key` on /api/admin/* when set.
  ADMIN_KEY: z.string().default(""),

  // Vercel Cron sends `Authorization: Bearer $CRON_SECRET` automatically when
  // this env var is set — used to verify /api/jobs/shipment/run isn't being
  // hit by anyone else.
  CRON_SECRET: z.string().default(""),

  // Delhivery (courier). Set only in .env.local (local dev) and the Vercel
  // dashboard (production) — never in the committed .env. Unset → shipment
  // creation is disabled; nothing else in the app depends on these.
  DELHIVERY_API_URL: z.string().default(""),
  DELHIVERY_API_TOKEN: z.string().default(""),
  DELHIVERY_CLIENT_NAME: z.string().default(""),
  DELHIVERY_PICKUP_LOCATION: z.string().default(""),
  // This Delhivery account has no shared-secret webhook signature available —
  // the long random path segment IS the secret (spec's own fallback: "treat
  // a long random path token as the minimum"). The webhook URL is
  // /api/webhooks/delhivery/<this value>.
  DELHIVERY_WEBHOOK_TOKEN: z.string().default(""),

  // Stock enforcement (inventory-v2.sql). "off" (default): no availability
  // check, no reservation, an order is never refused or held for stock, and
  // orders never decrement products.stock. "on": checkout refuses carts over
  // stock and confirmed orders reserve their units atomically. Switch on only
  // once every product's stock has been verified, and with approval.
  INVENTORY_ENFORCEMENT: z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : typeof v === "string" ? v.trim().toLowerCase() : v),
    z.enum(["off", "on"]).default("off"),
  ),

  // ─── Shipping ──────────────────────────────────────────────────────────
  // The courier for NEW shipments: delhivery or shiprocket. An existing
  // shipment is always handled by the courier recorded on its row
  // (shipments.provider), whatever this says, so switching it never moves a
  // shipment. A Shiprocket failure is never retried with Delhivery.
  //
  // When unset, LAUNCH_DEFAULT_SHIPPING_PROVIDER applies. It stays "delhivery"
  // until Shiprocket can actually ship in production (Stage 2 migrations run,
  // SHIPROCKET_* configured, every product's weight_g and SHIPPING_PACKAGING
  // set). Then set SHIPPING_PROVIDER_DEFAULT=shiprocket in the deployment, or
  // change LAUNCH_DEFAULT_SHIPPING_PROVIDER to "shiprocket" in one reviewed commit.
  SHIPPING_PROVIDER_DEFAULT: z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : typeof v === "string" ? v.trim().toLowerCase() : v),
    z.enum(["delhivery", "shiprocket"]).default(LAUNCH_DEFAULT_SHIPPING_PROVIDER),
  ),
  //
  // SHIPROCKET ONLY — CONROY's plastic-bag packaging, MEASURED (no defaults: a
  // Shiprocket shipment is never booked with a guessed weight or size — until
  // set, and until every product has weight_g, the Shiprocket order stops with
  // an error naming what's missing). Delhivery keeps production's rule: product
  // weight_g, 650 g per unit when unset, no dimensions sent.
  //   {"bagWeightG": <grams of ONE empty bag>,
  //    "parcels": {"1": {"lengthCm":…,"breadthCm":…,"heightCm":…}, "2": {…}, "3": {…}}}
  // parcels = the packed parcel's measured outer size for that many bags (1 bag per item).
  SHIPPING_PACKAGING: z.string().default(""),

  // ─── Shiprocket ────────────────────────────────────────────────────────
  // mock → in-process fake API, no network (default; development and tests)
  // live → the real API. Shiprocket has no sandbox: live IS production data,
  //        so outside NODE_ENV=production it additionally needs
  //        SHIPROCKET_NONPROD_LIVE_APPROVED=true, and booking anything real
  //        always needs SHIPROCKET_LIVE_BOOKING_ENABLED=true.
  // off  → every Shiprocket call fails safely.
  // In production, mock is refused for bookings (a fake AWB must never reach
  // a real customer) — set live (plus the booking switch) or off there.
  // Empty = unset (a blank deployment variable must not stop the server).
  SHIPROCKET_MODE: z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : typeof v === "string" ? v.trim().toLowerCase() : v),
    z.enum(["off", "mock", "live"]).default("mock"),
  ),
  SHIPROCKET_NONPROD_LIVE_APPROVED: z.enum(["true", "false"]).default("false"),
  // Second, independent switch for anything that creates/cancels a real
  // shipment. Read-only calls (tracking, serviceability) don't need it.
  SHIPROCKET_LIVE_BOOKING_ENABLED: z.enum(["true", "false"]).default("false"),
  // Live pickup requests (and the manifest that follows) are a separate
  // opt-in; mock mode always runs them. Off → booking stops at AWB + label
  // and an operator requests pickup from the admin panel.
  SHIPROCKET_PICKUP_ENABLED: z.enum(["true", "false"]).default("false"),
  // Order records only: with booking OFF, this lets the live provider create
  // the Shiprocket order (POST /orders/create/adhoc) and stop there — no AWB,
  // label, pickup or manifest. Used for a controlled first live order.
  SHIPROCKET_LIVE_ORDER_CREATE_ENABLED: z.enum(["true", "false"]).default("false"),
  SHIPROCKET_API_URL: z.string().trim().default("https://apiv2.shiprocket.in"),
  // API user (Settings → API → Add New API User) — not the main panel login.
  SHIPROCKET_API_EMAIL: z.string().trim().default(""),
  SHIPROCKET_API_PASSWORD: z.string().trim().default(""),
  // Exact pickup-location nickname registered in the Shiprocket panel.
  SHIPROCKET_PICKUP_LOCATION: z.string().trim().default(""),
  SHIPROCKET_PICKUP_PINCODE: z.string().trim().default(""),
  SHIPROCKET_CHANNEL_ID: z.string().trim().default(""),
  // Sent by Shiprocket as the x-api-key header on tracking webhooks.
  SHIPROCKET_WEBHOOK_TOKEN: z.string().trim().default(""),
  // recommended | cheapest | fastest | fixed (fixed uses SHIPROCKET_COURIER_ID)
  SHIPROCKET_COURIER_POLICY: z.enum(["recommended", "cheapest", "fastest", "fixed"]).default("recommended"),
  SHIPROCKET_COURIER_ID: z.string().trim().default(""),
  // What the AUTOMATIC path (COD order saved, prepaid payment verified, jobs,
  // cron) does with a Shiprocket shipment:
  //   order (default) — create the Shiprocket order and stop; an admin then
  //                     picks the courier and generates the AWB, label and
  //                     pickup from CONROY admin (live: needs
  //                     SHIPROCKET_LIVE_BOOKING_ENABLED=true).
  //   awb             — also assign the AWB (SHIPROCKET_COURIER_POLICY), label
  //                     and pickup automatically, where booking is enabled.
  // Delhivery bookings are unaffected (one call, as in production).
  SHIPROCKET_AUTO_BOOKING: z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : typeof v === "string" ? v.trim().toLowerCase() : v),
    z.enum(["order", "awb"]).default("order"),
  ),
  // Public tracking page; {awb} is replaced. Unverified — confirm with Shiprocket.
  SHIPROCKET_TRACKING_URL_TEMPLATE: z.string().default("https://shiprocket.co/tracking/{awb}"),
  // Mock mode only: where the fake label/manifest PDFs are served from (this
  // backend's own /api/dev/shiprocket-mock routes).
  SHIPROCKET_MOCK_ASSET_BASE: z.string().trim().default("http://localhost:4000/api"),
  // Public tracking page for Delhivery shipments ({awb} is replaced) — a plain
  // link shown in the admin panel, no API call.
  DELHIVERY_TRACKING_URL_TEMPLATE: z.string().default("https://www.delhivery.com/track/package/{awb}"),

  // How lifecycle WhatsApp messages are delivered:
  //   live     → sent through Meta (the approved templates)
  //   simulate → never sent; recorded in whatsapp_notifications as 'simulated'
  // Default: live in production, simulate everywhere else.
  WHATSAPP_DELIVERY: z.enum(["live", "simulate"]).optional(),
});

const parsed = EnvSchema.safeParse(process.env);

if (!parsed.success) {
  console.error("❌ Invalid environment configuration:");
  for (const issue of parsed.error.issues) {
    console.error(`   • ${issue.path.join(".")}: ${issue.message}`);
  }
  process.exit(1);
}

const supabaseConfigured = parsed.data.SUPABASE_URL.startsWith("http");
const twilioConfigured = Boolean(
  parsed.data.TWILIO_ACCOUNT_SID &&
    parsed.data.TWILIO_AUTH_TOKEN &&
    (parsed.data.TWILIO_FROM || parsed.data.TWILIO_MESSAGING_SERVICE_SID),
);
const whatsappConfigured = Boolean(
  parsed.data.WHATSAPP_ACCESS_TOKEN &&
    parsed.data.WHATSAPP_PHONE_NUMBER_ID &&
    parsed.data.WHATSAPP_TEMPLATE_NAME,
);
// A real OTP provider is available via WhatsApp, Twilio (direct), or Supabase.
const realOtpProvider = whatsappConfigured || twilioConfigured || supabaseConfigured;

if (!supabaseConfigured) {
  console.warn(
    "⚠️  Supabase not configured — catalog, orders and real auth are disabled.\n" +
      "   Phone OTP runs in MOCK mode. Add SUPABASE_* keys to .env to enable everything.\n",
  );
}

if (!parsed.data.ADMIN_KEY) {
  console.warn("⚠️  ADMIN_KEY is not set — the /admin API is OPEN. Set it before deploying.\n");
}

const isProduction = parsed.data.NODE_ENV === "production";
/** Shorter secrets are treated as absent: an HMAC key must not be guessable. */
const sessionSecretOk = parsed.data.CUSTOMER_SESSION_SECRET.length >= 32;

if (parsed.data.CUSTOMER_AUTH_MODE === "enforce" && !sessionSecretOk) {
  if (isProduction) {
    // Fail closed and loudly at boot, rather than rejecting every checkout.
    console.error("❌ CUSTOMER_AUTH_MODE=enforce requires CUSTOMER_SESSION_SECRET (at least 32 characters).");
    process.exit(1);
  }
  console.warn("⚠️  CUSTOMER_AUTH_MODE=enforce without a usable CUSTOMER_SESSION_SECRET — customer endpoints will return 503.\n");
} else if (parsed.data.CUSTOMER_AUTH_MODE === "soft" && !sessionSecretOk) {
  console.warn("⚠️  CUSTOMER_SESSION_SECRET is missing or under 32 characters — signed sessions are off (soft mode acts as off).\n");
}

if (isProduction && parsed.data.OTP_MOCK !== "false") {
  console.warn('⚠️  OTP_MOCK is not "false" in production — ignored: OTP test mode is never enabled in production.\n');
}

if (parsed.data.PAYMENTS_ALLOW_DEMO_CHECKOUT === "true" && parsed.data.NODE_ENV === "production") {
  console.error("❌ PAYMENTS_ALLOW_DEMO_CHECKOUT=true is not allowed in production.");
  process.exit(1);
}

const shiprocketMode = parsed.data.SHIPROCKET_MODE;
const shiprocketIsDefault = parsed.data.SHIPPING_PROVIDER_DEFAULT === "shiprocket";
// Shiprocket's startup warnings matter while it books new shipments (the
// default); with SHIPPING_PROVIDER_DEFAULT=delhivery it is dormant and quiet.
if (shiprocketIsDefault && shiprocketMode === "off") {
  console.warn("⚠️  SHIPPING_PROVIDER_DEFAULT=shiprocket but SHIPROCKET_MODE=off — new shipments will fail.\n");
}
if (isProduction && shiprocketIsDefault && shiprocketMode === "mock") {
  console.error("❌ SHIPROCKET_MODE=mock in production — shipment booking is refused. Set SHIPROCKET_MODE=live (and SHIPROCKET_LIVE_BOOKING_ENABLED=true) to ship.\n");
}
// Vercel's Production deployment is production for Shiprocket even when the
// project's NODE_ENV variable says otherwise (it does on CONROY's project).
// Scoped to this approval only: OTP, WhatsApp and the other guards still key
// off NODE_ENV. Preview deployments stay refused.
const onVercelProduction = process.env.VERCEL_ENV === "production";
const shiprocketLiveApprovedHere =
  isProduction || onVercelProduction || parsed.data.SHIPROCKET_NONPROD_LIVE_APPROVED === "true";
if (shiprocketIsDefault && shiprocketMode === "live" && !shiprocketLiveApprovedHere) {
  console.warn("⚠️  SHIPROCKET_MODE=live outside production without SHIPROCKET_NONPROD_LIVE_APPROVED=true — every Shiprocket call is refused.\n");
}

export const env = {
  ...parsed.data,
  // Fall back to harmless placeholders so the Supabase client can be created
  // without throwing when keys are absent (those endpoints simply won't work).
  SUPABASE_URL: supabaseConfigured ? parsed.data.SUPABASE_URL : "https://placeholder.supabase.co",
  SUPABASE_ANON_KEY: parsed.data.SUPABASE_ANON_KEY || "placeholder-anon-key",
  SUPABASE_SERVICE_ROLE_KEY: parsed.data.SUPABASE_SERVICE_ROLE_KEY || "placeholder-service-key",
  supabaseConfigured,
  corsOrigins: parsed.data.CORS_ORIGINS.split(",").map((s) => s.trim()).filter(Boolean),
  isProd: parsed.data.NODE_ENV === "production",
  // OTP is sent either directly via Twilio (TWILIO_* set) or by Supabase phone
  // auth. Force mock OTP unless a real provider is configured, or OTP_MOCK≠false.
  // OTP test mode (a fixed code, nothing sent) is NEVER on in production,
  // whatever OTP_MOCK says: with signed sessions it would let anyone sign in
  // as any phone number. Production without a real provider falls through to
  // Supabase phone auth, which fails closed.
  otpMock: !isProduction && (parsed.data.OTP_MOCK !== "false" || !realOtpProvider),
  customerAuthMode: parsed.data.CUSTOMER_AUTH_MODE,
  sessionSecretOk,
  demoCheckoutAllowed: parsed.data.PAYMENTS_ALLOW_DEMO_CHECKOUT === "true",
  /** Live Shiprocket calls may be made at all from this environment. */
  shiprocketLiveApproved: shiprocketMode === "live" && shiprocketLiveApprovedHere,
  shiprocketLiveBookingAllowed:
    shiprocketMode === "live" && shiprocketLiveApprovedHere && parsed.data.SHIPROCKET_LIVE_BOOKING_ENABLED === "true",
  /** The Shiprocket order record may be created (full booking implies it). */
  shiprocketLiveOrderCreateAllowed:
    shiprocketMode === "live" &&
    shiprocketLiveApprovedHere &&
    (parsed.data.SHIPROCKET_LIVE_BOOKING_ENABLED === "true" || parsed.data.SHIPROCKET_LIVE_ORDER_CREATE_ENABLED === "true"),
  /** Mock bookings are never allowed to reach real customers. */
  shiprocketMockBlocked: isProduction && shiprocketMode === "mock",
  /** Pickup + manifest run after AWB: always in mock, by opt-in when live. */
  shiprocketPickupEnabled: shiprocketMode === "mock" || parsed.data.SHIPROCKET_PICKUP_ENABLED === "true",
  whatsappDelivery: parsed.data.WHATSAPP_DELIVERY ?? (isProduction ? "live" : "simulate"),
};
