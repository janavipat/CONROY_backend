import { applyTestEnv } from "./env.js";

/**
 * Live, approved, ORDER-ONLY: the Shiprocket order record may be created,
 * nothing after it (booking and pickup OFF). Exercised only against the
 * stubbed Shiprocket host — the network guard blocks every real one.
 */
applyTestEnv({
  SHIPROCKET_MODE: "live",
  SHIPROCKET_NONPROD_LIVE_APPROVED: "true",
  SHIPROCKET_LIVE_BOOKING_ENABLED: "false",
  SHIPROCKET_PICKUP_ENABLED: "false",
  SHIPROCKET_LIVE_ORDER_CREATE_ENABLED: "true",
});
