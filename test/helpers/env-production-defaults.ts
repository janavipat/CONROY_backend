import { applyTestEnv } from "./env.js";

/**
 * The TARGET production configuration: Shiprocket selected for NEW shipments
 * (SHIPPING_PROVIDER_DEFAULT=shiprocket), SHIPROCKET_AUTO_BOOKING and
 * INVENTORY_ENFORCEMENT unset (empty = unset) → the automatic step creates the
 * Shiprocket order only, and stock is not enforced. Existing Delhivery
 * shipments stay with Delhivery (stubbed host https://delhivery-api.test).
 * The launch configuration (unset → Delhivery) is env-launch-defaults.ts.
 */
applyTestEnv({ SHIPPING_PROVIDER_DEFAULT: "shiprocket", SHIPROCKET_AUTO_BOOKING: "", INVENTORY_ENFORCEMENT: "" });
