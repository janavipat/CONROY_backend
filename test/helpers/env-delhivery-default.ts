import { applyTestEnv } from "./env.js";

/**
 * Production's configuration: SHIPPING_PROVIDER_DEFAULT unset (an empty value
 * is "unset" — it is never deleted, so a value in a local .env can't creep in
 * through dotenv) → Delhivery books every new shipment. Shiprocket keeps
 * every safety default (mock mode, live order creation and booking OFF).
 * Delhivery is the stubbed host https://delhivery-api.test.
 */
applyTestEnv({ SHIPPING_PROVIDER_DEFAULT: "" });
