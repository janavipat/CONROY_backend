import { applyTestEnv } from "./env.js";

/**
 * Live mode with booking AND pickup enabled — the state a fully switched-on
 * production deployment runs in. Used to exercise the live transport's write
 * paths (create, AWB, retries) against the stubbed Shiprocket host only: the
 * network guard still blocks every real host.
 */
applyTestEnv({
  SHIPROCKET_MODE: "live",
  SHIPROCKET_NONPROD_LIVE_APPROVED: "true",
  SHIPROCKET_LIVE_BOOKING_ENABLED: "true",
  SHIPROCKET_PICKUP_ENABLED: "true",
});
