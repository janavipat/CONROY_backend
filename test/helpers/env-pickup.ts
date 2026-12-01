import { applyTestEnv } from "./env.js";

/** The local sandbox's pickup address (local-data/shiprocket-pickup.json). */
applyTestEnv({ SHIPROCKET_PICKUP_LOCATION: "warehouse", SHIPROCKET_PICKUP_PINCODE: "360005" });
