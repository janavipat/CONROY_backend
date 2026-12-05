import { env } from "../../config/env.js";
import { delhiveryProvider } from "./providers/delhivery/index.js";
import { shiprocketProvider } from "./providers/shiprocket/index.js";
import type { ProviderName, ShippingProvider } from "./provider.js";

/**
 * The only way business logic reaches a courier.
 *
 *  - NEW shipments use SHIPPING_PROVIDER_DEFAULT — "delhivery" unless it is
 *    set to "shiprocket". Delhivery is production's courier and the default;
 *    Shiprocket stays dormant until configuration switches it on.
 *  - An EXISTING shipment is always handled by the courier recorded on its row
 *    (`shipments.provider`), whatever the current default — so switching the
 *    default (forward or back) never strands a shipment.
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

/** Courier name for NEW shipments. */
export function defaultProviderName(): ProviderName {
  return env.SHIPPING_PROVIDER_DEFAULT;
}

/** The courier every NEW shipment is booked with (SHIPPING_PROVIDER_DEFAULT). */
export function activeProvider(): ShippingProvider {
  return getProvider(defaultProviderName());
}

/** The courier name recorded on a row; missing or unknown → Delhivery. */
export function rowProviderName(row: { provider?: string | null } | null | undefined): ProviderName {
  const name = row?.provider;
  return isProviderName(name) ? name : "delhivery";
}

/**
 * The courier that holds an existing shipment row. A row without a (known)
 * provider predates the column and was written by Delhivery — the only
 * courier that existed then, and the column's database default.
 */
export function providerForShipment(row: { provider?: string | null } | null | undefined): ShippingProvider {
  return getProvider(rowProviderName(row));
}

/** "Shiprocket" / "Delhivery" for messages. Missing/unknown → Delhivery. */
export function providerLabel(name: string | null | undefined): string {
  return name === "shiprocket" ? "Shiprocket" : "Delhivery";
}
