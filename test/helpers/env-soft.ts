import { applyTestEnv } from "./env.js";

/** The rollout default: soft customer auth (current frontend keeps working). */
applyTestEnv({ CUSTOMER_AUTH_MODE: "soft" });
