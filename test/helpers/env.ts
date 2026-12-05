/**
 * Test environment. MUST be the first import of every test file.
 *
 * The repository still tracks a `.env` with real credentials (see the security
 * plan). dotenv never overrides a variable that is already set, so every key
 * named in that file is set here first — to a fake value or to "" — which
 * guarantees no real credential is ever loaded by a test run.
 */
import fs from "node:fs";
import path from "node:path";

const fakes: Record<string, string> = {
  NODE_ENV: "test",
  SUPABASE_URL: "https://fake-project.supabase.test",
  SUPABASE_ANON_KEY: "fake-anon",
  SUPABASE_SERVICE_ROLE_KEY: "fake-service",
  ADMIN_KEY: "test-admin-key",
  CORS_ORIGINS: "http://localhost:3000",
  OTP_MOCK: "true",
  OTP_TEST_CODE: "000000",
  // Non-secret settings named in the committed .env: blanking them would
  // replace their defaults with "", so they get their normal values.
  OTP_DEFAULT_COUNTRY_CODE: "+91",
  PORT: "4000",
  SMTP_PORT: "587",
  FIREBASE_MAIL_COLLECTION: "mail",
  WHATSAPP_TEMPLATE_LANG: "en_US",
  WHATSAPP_OTP_BUTTON: "true",
  RAZORPAY_KEY_ID: "rzp_test_fake",
  RAZORPAY_KEY_SECRET: "test_key_secret",
  RAZORPAY_WEBHOOK_SECRET: "test_webhook_secret",
  CUSTOMER_SESSION_SECRET: "test-customer-session-secret-0123456789abcdef",
  // Most suites assert the final (enforced) state; auth-modes.test.ts covers soft/off.
  CUSTOMER_AUTH_MODE: "enforce",
  PAYMENTS_ALLOW_DEMO_CHECKOUT: "false",
  CRON_SECRET: "cron-test",
  // TEST FIXTURE ONLY — invented plastic-bag values for the tests. CONROY's
  // real bag weight and measured parcel sizes have not been supplied yet and
  // are deliberately not configured anywhere else.
  SHIPPING_PACKAGING: JSON.stringify({
    bagWeightG: 20,
    parcels: {
      "1": { lengthCm: 30, breadthCm: 25, heightCm: 3 },
      "2": { lengthCm: 30, breadthCm: 25, heightCm: 6 },
      "3": { lengthCm: 32, breadthCm: 26, heightCm: 9 },
    },
  }),
  WHATSAPP_DELIVERY: "simulate",
  // Shiprocket is also the code default (unset → Shiprocket); set here so the
  // suites don't depend on it. Delhivery as the default for new shipments is
  // covered by delhivery-equivalence.test.ts (env-delhivery-default.ts).
  SHIPPING_PROVIDER_DEFAULT: "shiprocket",
  // Most Shiprocket suites follow a booking through to the AWB. Production's
  // default (unset → "order": the automatic step creates the Shiprocket order
  // only) is covered by dual-courier.test.ts (env-production-defaults.ts).
  SHIPROCKET_AUTO_BOOKING: "awb",
  // The stock suites were written with enforcement on. Production default
  // (unset → off) is covered by inventory-off-default.test.ts.
  INVENTORY_ENFORCEMENT: "on",
  // Delhivery: fake values, a stubbed host (test/helpers/net.ts blocks every
  // real one). Never production's credentials.
  DELHIVERY_API_URL: "https://delhivery-api.test",
  DELHIVERY_API_TOKEN: "fake-delhivery-token",
  DELHIVERY_CLIENT_NAME: "CONROY-TEST",
  DELHIVERY_PICKUP_LOCATION: "CONROY TEST PICKUP",
  DELHIVERY_WEBHOOK_TOKEN: "dl-hook-token",
  SHIPROCKET_MODE: "mock",
  SHIPROCKET_LIVE_BOOKING_ENABLED: "false",
  SHIPROCKET_API_URL: "https://shiprocket-api.test",
  SHIPROCKET_API_EMAIL: "api-user@conroy.test",
  SHIPROCKET_API_PASSWORD: "fake-password",
  SHIPROCKET_PICKUP_LOCATION: "Primary",
  SHIPROCKET_PICKUP_PINCODE: "380015",
  SHIPROCKET_WEBHOOK_TOKEN: "sr-hook-token",
  SHIPROCKET_COURIER_POLICY: "recommended",
};

/** Applies the test environment, with per-file overrides. */
export function applyTestEnv(overrides: Record<string, string> = {}): void {
  const committed = path.resolve(process.cwd(), ".env");
  if (fs.existsSync(committed)) {
    for (const line of fs.readFileSync(committed, "utf8").split(/\r?\n/)) {
      const key = line.match(/^\s*([A-Z0-9_]+)\s*=/)?.[1];
      if (key) process.env[key] = "";
    }
  }
  for (const [k, v] of Object.entries({ ...fakes, ...overrides })) process.env[k] = v;
}

applyTestEnv(JSON.parse(process.env.TEST_ENV_OVERRIDES || "{}"));
