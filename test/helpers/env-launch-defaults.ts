import { applyTestEnv } from "./env.js";

/**
 * Production as deployed at launch: nothing set — SHIPPING_PROVIDER_DEFAULT,
 * SHIPROCKET_MODE, SHIPROCKET_AUTO_BOOKING, INVENTORY_ENFORCEMENT and
 * SHIPPING_PACKAGING all unset → new shipments go to Delhivery (the launch
 * default), Shiprocket stays dormant. Delhivery is the stubbed host.
 */
applyTestEnv({ SHIPPING_PROVIDER_DEFAULT: "", SHIPROCKET_AUTO_BOOKING: "", INVENTORY_ENFORCEMENT: "", SHIPPING_PACKAGING: "" });
