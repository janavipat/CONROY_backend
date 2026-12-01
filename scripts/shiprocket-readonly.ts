/**
 * The only Shiprocket requests the LOCAL sandbox may send to the real API
 * while live booking is disabled: the login, and a short list of read-only
 * GETs. Everything else — creating orders, AWBs, labels, pickups, manifests,
 * cancellations — is refused here, before it can leave the machine.
 *
 * A second, independent check lives in the backend itself
 * (providers/shiprocket/transport.ts): while booking is disabled it refuses
 * every non-GET request other than the login.
 */

export const SHIPROCKET_HOST = "apiv2.shiprocket.in";

/** Read-only endpoints, by path prefix (all GET). */
const READ_ONLY_GET_PREFIXES = [
  "/v1/external/courier/serviceability/", // couriers + rates
  "/v1/external/courier/track/", // tracking (awb / shipment / order)
  "/v1/external/orders/show/", // one order's details
];

/** Read-only endpoints matched exactly (all GET). */
const READ_ONLY_GET_EXACT = [
  "/v1/external/settings/company/pickup", // pickup locations
  "/v1/external/orders", // order search
];

/** Creates the order record only — allowed solely in --create-one-order mode, behind the approval gate. */
export const CREATE_ORDER_PATH = "/v1/external/orders/create/adhoc";

export function isAllowedShiprocketRequest(method: string, path: string, opts: { allowCreateOrder?: boolean } = {}): boolean {
  const m = method.toUpperCase();
  if (m === "POST" && path === "/v1/external/auth/login") return true;
  if (m === "POST" && path === CREATE_ORDER_PATH) return opts.allowCreateOrder === true;
  if (m !== "GET") return false;
  return READ_ONLY_GET_EXACT.includes(path) || READ_ONLY_GET_PREFIXES.some((p) => path.startsWith(p));
}
