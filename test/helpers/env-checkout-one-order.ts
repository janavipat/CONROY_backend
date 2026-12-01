import { applyTestEnv } from "./env.js";

/**
 * The local one-order sandbox's configuration, for the full checkout test:
 * order-only Shiprocket (booking and pickup OFF), the storefront's auth mode
 * (it sends no session token), the temporary box and the "warehouse" pickup.
 * Shiprocket itself is a stubbed host — nothing real is reached.
 */
applyTestEnv({
  SHIPROCKET_MODE: "live",
  SHIPROCKET_NONPROD_LIVE_APPROVED: "true",
  SHIPROCKET_LIVE_BOOKING_ENABLED: "false",
  SHIPROCKET_PICKUP_ENABLED: "false",
  SHIPROCKET_LIVE_ORDER_CREATE_ENABLED: "true",
  CUSTOMER_AUTH_MODE: "soft",
  SHIPROCKET_PICKUP_LOCATION: "warehouse",
  SHIPROCKET_PICKUP_PINCODE: "360005",
  SHIPPING_PACKAGES: JSON.stringify([{ code: "TEMP-TEST-2", maxUnits: 2, lengthCm: 35, breadthCm: 25, heightCm: 8, boxWeightG: 100 }]),
});
