import { applyTestEnv } from "./env.js";

/**
 * Real-mode WhatsApp OTP (OTP_MOCK=false) against a STUBBED Meta Graph API.
 * Fake token, fake phone-number id, fake app secret — nothing real is reached
 * (the network guard blocks every host the test doesn't stub).
 */
applyTestEnv({
  OTP_MOCK: "false",
  OTP_CHANNEL: "whatsapp",
  OTP_TTL_MINUTES: "5",
  WHATSAPP_ACCESS_TOKEN: "test-wa-token",
  WHATSAPP_PHONE_NUMBER_ID: "100200300",
  WHATSAPP_TEMPLATE_NAME: "conroy_login_otp",
  WHATSAPP_TEMPLATE_LANG: "en",
  WHATSAPP_OTP_BUTTON: "true",
  WHATSAPP_WEBHOOK_VERIFY_TOKEN: "test-verify-token",
  WHATSAPP_APP_SECRET: "test-app-secret",
});
