import { env } from "../../config/env.js";
import { shiprocketProvider } from "./providers/shiprocket/index.js";
import type { ProviderName, ShippingError, ShippingProvider } from "./provider.js";

/**
 * The only way business logic reaches a courier.
 *
 * Shiprocket is the single active courier: every new shipment is booked with
 * it, and there is no provider choice anywhere.
 *
 * Shipments booked with Delhivery before the switch keep provider =
 * 'delhivery' on their row. Their records, AWBs and event history stay
 * readable, but the Delhivery API integration is gone — those rows get the
 * stand-in below, which never makes a network call and tells the operator to
 * act in the Delhivery panel instead.
 */

export function isProviderName(value: unknown): value is ProviderName {
  return value === "shiprocket" || value === "delhivery";
}

const RETIRED = "The Delhivery integration has been retired — this shipment was booked with Delhivery before the switch to Shiprocket. Manage it in the Delhivery panel.";
const retiredError = (): ShippingError => ({ message: RETIRED, classification: "permanent", code: "PROVIDER_RETIRED" });

/** Read-only stand-in for historical Delhivery shipments. No network, ever. */
export const retiredDelhivery: ShippingProvider = {
  name: "delhivery",
  async createShipment(input) {
    return { ok: false, refNo: input.orderId, raw: null, error: retiredError() };
  },
  async cancelBooking() {
    return { outcome: "failed", message: RETIRED, raw: null };
  },
  async trackShipment() {
    return { ok: false, events: [], raw: null, error: retiredError() };
  },
  async generateLabel() {
    return { ok: false, error: retiredError() };
  },
  async generateManifest() {
    return { ok: false, error: retiredError() };
  },
  async requestPickup() {
    return { ok: false, raw: null, error: retiredError() };
  },
  async checkServiceability() {
    return { ok: false, serviceable: false, codAvailable: false, prepaidAvailable: false, raw: null, error: retiredError() };
  },
  async findExisting() {
    return null;
  },
  trackingUrl: (awb) => env.DELHIVERY_TRACKING_URL_TEMPLATE.replace("{awb}", encodeURIComponent(awb)),
  normalizeStatus: () => null,
};

/** The courier every new shipment is booked with. */
export function activeProvider(): ShippingProvider {
  return shiprocketProvider;
}

/**
 * The courier that holds an existing shipment row. A row without a provider
 * predates the column and was written by the only courier that existed then.
 */
export function providerForShipment(row: { provider?: string | null } | null | undefined): ShippingProvider {
  const name = row?.provider;
  if (name === "shiprocket") return shiprocketProvider;
  return retiredDelhivery;
}

/** "Shiprocket" / "Delhivery" for messages. */
export function providerLabel(name: string | null | undefined): string {
  return name === "delhivery" ? "Delhivery" : "Shiprocket";
}
