import { env } from "../../config/env.js";
import { delhiveryProvider } from "./providers/delhivery/index.js";
import { shiprocketProvider } from "./providers/shiprocket/index.js";
import type { ProviderName, ShippingProvider } from "./provider.js";

/**
 * The only way business logic reaches a courier.
 *
 * Rule: an existing shipment is ALWAYS handled by the provider recorded on
 * its row (`shipments.provider`), whatever the current default — so switching
 * SHIPPING_PROVIDER_DEFAULT (forward or back) never strands a shipment. Only
 * new shipments read the default.
 */

const PROVIDERS: Record<ProviderName, ShippingProvider> = {
  delhivery: delhiveryProvider,
  shiprocket: shiprocketProvider,
};

export function isProviderName(value: unknown): value is ProviderName {
  return value === "delhivery" || value === "shiprocket";
}

export function getProvider(name: ProviderName): ShippingProvider {
  return PROVIDERS[name];
}

/** Provider for NEW shipments. */
export function defaultProviderName(): ProviderName {
  return env.SHIPPING_PROVIDER_DEFAULT;
}

/**
 * Provider for an existing shipment row. Rows written before the provider
 * column was read have provider = 'delhivery' (the column default), and a row
 * somehow without one is Delhivery's — the only courier that ever existed.
 */
export function providerForShipment(row: { provider?: string | null } | null | undefined): ShippingProvider {
  const name = row?.provider;
  return getProvider(isProviderName(name) ? name : "delhivery");
}
