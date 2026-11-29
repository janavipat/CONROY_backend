import { applyTestEnv } from "./env.js";

/**
 * Live mode, approved for this (non-production) environment, but with booking
 * NOT enabled — the state a first live deployment starts in. The transport is
 * still the network guard, so nothing real can be reached either way.
 */
applyTestEnv({
  SHIPROCKET_MODE: "live",
  SHIPROCKET_NONPROD_LIVE_APPROVED: "true",
  SHIPROCKET_LIVE_BOOKING_ENABLED: "false",
});
