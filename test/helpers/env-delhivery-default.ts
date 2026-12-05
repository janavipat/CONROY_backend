import { applyTestEnv } from "./env.js";

/**
 * Delhivery selected for new shipments (SHIPPING_PROVIDER_DEFAULT=delhivery —
 * production's behaviour before this release, and the setting to fall back to
 * by configuration). Delhivery books every new shipment exactly as production
 * does. Shiprocket keeps every safety default (mock mode, live order creation
 * and booking OFF). Delhivery is the stubbed host https://delhivery-api.test.
 */
applyTestEnv({ SHIPPING_PROVIDER_DEFAULT: "delhivery" });
