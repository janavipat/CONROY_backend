import { applyTestEnv } from "./env.js";

/**
 * Real-mode OTP with WhatsApp NOT configured but Twilio SMS configured (fake
 * values): proves the WhatsApp channel never silently falls back to SMS.
 */
applyTestEnv({
  OTP_MOCK: "false",
  OTP_CHANNEL: "whatsapp",
  WHATSAPP_ACCESS_TOKEN: "",
  WHATSAPP_PHONE_NUMBER_ID: "",
  WHATSAPP_TEMPLATE_NAME: "",
  TWILIO_ACCOUNT_SID: "ACtest",
  TWILIO_AUTH_TOKEN: "test-twilio-token",
  TWILIO_FROM: "+15005550006",
});
