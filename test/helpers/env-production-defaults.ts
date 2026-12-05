import { applyTestEnv } from "./env.js";

/**
 * Stage 2's production configuration: SHIPPING_PROVIDER_DEFAULT and
 * INVENTORY_ENFORCEMENT unset (empty = unset) → Delhivery books new
 * shipments and stock is not enforced. Shiprocket keeps its safety defaults.
 */
applyTestEnv({ SHIPPING_PROVIDER_DEFAULT: "", INVENTORY_ENFORCEMENT: "" });
