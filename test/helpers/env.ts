/**
 * Test environment. MUST be the first import of every test file.
 *
 * The repository tracks a `.env` with real credentials. dotenv never
 * overrides a variable that is already set, so every key named in that file
 * is blanked here first and the fakes below are set, which guarantees no real
 * credential is ever loaded by a test run. Real-mode WhatsApp OTP runs
 * against a STUBBED Graph API (see net.ts: every other host is blocked).
 */
import fs from "node:fs";
import path from "node:path";

const committed = path.resolve(process.cwd(), ".env");
if (fs.existsSync(committed)) {
  for (const line of fs.readFileSync(committed, "utf8").split(/\r?\n/)) {
    const key = line.match(/^\s*([A-Z0-9_]+)\s*=/)?.[1];
    if (key) process.env[key] = "";
  }
}

Object.assign(process.env, {
  NODE_ENV: "test",
  SUPABASE_URL: "https://fake-project.supabase.test",
  SUPABASE_ANON_KEY: "fake-anon",
  SUPABASE_SERVICE_ROLE_KEY: "fake-service",
  ADMIN_KEY: "test-admin-key",
  CORS_ORIGINS: "http://localhost:3000",
  PORT: "4000",
  SMTP_PORT: "587",
  FIREBASE_MAIL_COLLECTION: "mail",
  OTP_DEFAULT_COUNTRY_CODE: "+91",
  OTP_MOCK: "false",
  OTP_TEST_CODE: "000000",
  WHATSAPP_ACCESS_TOKEN: "test-wa-token",
  WHATSAPP_PHONE_NUMBER_ID: "100200300",
  WHATSAPP_TEMPLATE_NAME: "otp_auth",
  WHATSAPP_TEMPLATE_LANG: "en",
  WHATSAPP_OTP_BUTTON: "true",
});
