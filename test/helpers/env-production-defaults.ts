import { applyTestEnv } from "./env.js";

/**
 * This release's production configuration: SHIPPING_PROVIDER_DEFAULT,
 * SHIPROCKET_AUTO_BOOKING and INVENTORY_ENFORCEMENT unset (empty = unset) →
 * Shiprocket is the courier for NEW shipments, the automatic step creates the
 * Shiprocket order only, and stock is not enforced. Existing Delhivery
 * shipments stay with Delhivery (stubbed host https://delhivery-api.test).
 */
applyTestEnv({ SHIPPING_PROVIDER_DEFAULT: "", SHIPROCKET_AUTO_BOOKING: "", INVENTORY_ENFORCEMENT: "" });
