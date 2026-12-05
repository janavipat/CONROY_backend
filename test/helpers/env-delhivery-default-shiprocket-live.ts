import { applyTestEnv } from "./env.js";

/**
 * The worst case for "Shiprocket stays dormant when Delhivery is selected":
 * every Shiprocket switch ON (live, approved, automatic order creation,
 * booking and pickup) while SHIPPING_PROVIDER_DEFAULT=delhivery. Shiprocket is
 * a stubbed host here — net.ts blocks every real one — so any request to it is seen.
 */
applyTestEnv({
  SHIPPING_PROVIDER_DEFAULT: "delhivery",
  SHIPROCKET_MODE: "live",
  SHIPROCKET_NONPROD_LIVE_APPROVED: "true",
  SHIPROCKET_LIVE_ORDER_CREATE_ENABLED: "true",
  SHIPROCKET_LIVE_BOOKING_ENABLED: "true",
  SHIPROCKET_PICKUP_ENABLED: "true",
});
