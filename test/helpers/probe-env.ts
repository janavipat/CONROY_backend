/**
 * Child-process probe for startup guards: applies the test environment plus
 * the JSON overrides in argv[2], loads config/env.ts, prints the derived
 * flags as JSON. A guard that refuses to start shows up as a non-zero exit.
 */
import { applyTestEnv } from "./env.js";

applyTestEnv(JSON.parse(process.argv[2] ?? "{}"));
const { env } = await import("../../src/config/env.js");
console.log(
  "PROBE " +
    JSON.stringify({
      otpMock: env.otpMock,
      mode: env.customerAuthMode,
      sessionSecretOk: env.sessionSecretOk,
      live: env.shiprocketLiveBookingAllowed,
      liveApproved: env.shiprocketLiveApproved,
      mockBlocked: env.shiprocketMockBlocked,
      pickup: env.shiprocketPickupEnabled,
      shiprocketMode: env.SHIPROCKET_MODE,
      whatsapp: env.whatsappDelivery,
      provider: env.SHIPPING_PROVIDER_DEFAULT,
      autoBooking: env.SHIPROCKET_AUTO_BOOKING,
    }),
);
