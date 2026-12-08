import { applyTestEnv } from "./env.js";

/**
 * Production's Shiprocket set-up (live, order-only, automatic step creates
 * the Shiprocket order) with LIVE WhatsApp delivery — against a stubbed
 * Shiprocket host and a stubbed Meta Graph API. Fake token and phone-number
 * id; the network guard blocks every real host.
 */
applyTestEnv({
  SHIPROCKET_MODE: "live",
  SHIPROCKET_NONPROD_LIVE_APPROVED: "true",
  SHIPROCKET_LIVE_BOOKING_ENABLED: "false",
  SHIPROCKET_PICKUP_ENABLED: "false",
  SHIPROCKET_LIVE_ORDER_CREATE_ENABLED: "true",
  SHIPROCKET_AUTO_BOOKING: "order",
  WHATSAPP_DELIVERY: "live",
  WHATSAPP_ACCESS_TOKEN: "test-wa-token",
  WHATSAPP_PHONE_NUMBER_ID: "100200300",
  WHATSAPP_TEMPLATE_NAME: "conroy_login_otp",
  WHATSAPP_TEMPLATE_LANG: "en",
});
