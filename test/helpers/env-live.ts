import { applyTestEnv } from "./env.js";

/** Live mode with booking NOT enabled — the production-default safety state. */
applyTestEnv({
  SHIPROCKET_MODE: "live",
  SHIPROCKET_LIVE_BOOKING_ENABLED: "false",
  SHIPPING_PROVIDER_DEFAULT: "shiprocket",
});
