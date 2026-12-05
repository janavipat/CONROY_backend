import { applyTestEnv } from "./env.js";

/**
 * Stage 1 OTP scenarios (test/otp-scenarios.test.ts): real-mode WhatsApp OTP
 * (OTP_MOCK=false) against a STUBBED Meta Graph API, configured like
 * production (template otp_auth, language en, copy-code button). Fake token
 * and phone-number id; net.ts blocks every host the test doesn't stub.
 */
applyTestEnv({
  OTP_MOCK: "false",
  OTP_CHANNEL: "whatsapp",
  OTP_TTL_MINUTES: "5",
  WHATSAPP_ACCESS_TOKEN: "test-wa-token",
  WHATSAPP_PHONE_NUMBER_ID: "100200300",
  WHATSAPP_TEMPLATE_NAME: "otp_auth",
  WHATSAPP_TEMPLATE_LANG: "en",
  WHATSAPP_OTP_BUTTON: "true",
});
