import { env } from "../../../../config/env.js";
import type { ShippingError } from "../../provider.js";
import { activeTransport, ShiprocketAuthError, ShiprocketNetworkError, ShiprocketWriteBlockedError, type SrRequest, type SrResponse } from "./transport.js";

/** Helpers shared by every Shiprocket module: the call wrapper, error
 *  classification and the safety gate for anything that writes. */

export const PERMANENT = (message: string, code?: string): ShippingError => ({ message, classification: "permanent", code });
export const TRANSIENT = (message: string, code?: string): ShippingError => ({ message, classification: "transient", code });

/**
 * Why a write (create, AWB, pickup, manifest, label, cancel) must not happen
 * right now, or null when it may. Every write path checks this first.
 */
export function bookingBlockedReason(): string | null {
  if (env.SHIPROCKET_MODE === "off") return "Shiprocket is disabled (SHIPROCKET_MODE=off).";
  if (env.shiprocketMockBlocked) {
    return "SHIPROCKET_MODE=mock is not allowed to book shipments in production — set SHIPROCKET_MODE=live.";
  }
  if (env.SHIPROCKET_MODE === "live" && !env.shiprocketLiveApproved) {
    return "Live Shiprocket calls are not approved in this environment (SHIPROCKET_NONPROD_LIVE_APPROVED is not true).";
  }
  if (env.SHIPROCKET_MODE === "live" && !env.shiprocketLiveBookingAllowed) {
    return "Live Shiprocket booking is disabled (SHIPROCKET_LIVE_BOOKING_ENABLED is not true).";
  }
  return null;
}

/**
 * Why creating the Shiprocket ORDER record must not happen right now, or null
 * when it may. Looser than bookingBlockedReason in exactly one case: live
 * mode with SHIPROCKET_LIVE_ORDER_CREATE_ENABLED=true and booking off — the
 * order record may be created, but nothing after it (AWB, label, pickup,
 * manifest, cancel) is.
 */
export function orderCreateBlockedReason(): string | null {
  const booking = bookingBlockedReason();
  if (!booking) return null;
  if (env.shiprocketLiveOrderCreateAllowed) return null;
  return booking;
}

/**
 * Why cancelling a Shiprocket ORDER (POST /orders/cancel) must not happen
 * now, or null. Allowed wherever creating one is: an order CONROY may create
 * automatically, it must also be able to cancel when the customer cancels.
 */
export function cancelBlockedReason(): string | null {
  return orderCreateBlockedReason();
}

/** True when this run may create the order record but must stop before the AWB. */
export function orderOnlyMode(): boolean {
  return orderCreateBlockedReason() === null && bookingBlockedReason() !== null;
}

export type CallResult<T> = SrResponse<T> | { error: ShippingError };

export async function call<T = Record<string, unknown>>(req: SrRequest): Promise<CallResult<T>> {
  const transport = activeTransport();
  if (!transport) {
    return {
      error: PERMANENT(
        env.SHIPROCKET_MODE === "live"
          ? "Live Shiprocket calls are not approved in this environment."
          : env.shiprocketMockBlocked
            ? "SHIPROCKET_MODE=mock is not allowed in production — set SHIPROCKET_MODE=live."
            : "Shiprocket is disabled (SHIPROCKET_MODE=off).",
        "DISABLED",
      ),
    };
  }
  try {
    return await transport<T>(req);
  } catch (err) {
    if (err instanceof ShiprocketNetworkError) return { error: TRANSIENT(`Shiprocket unreachable: ${err.message}`, "NETWORK") };
    if (err instanceof ShiprocketAuthError) return { error: PERMANENT(err.message, "AUTH") };
    if (err instanceof ShiprocketWriteBlockedError) return { error: PERMANENT(err.message, "BOOKING_DISABLED") };
    return { error: TRANSIENT(err instanceof Error ? err.message : String(err)) };
  }
}

export function isError<T>(r: CallResult<T>): r is { error: ShippingError } {
  return "error" in r;
}

/** Shiprocket replies 200 to some failures; HTTP status alone is not enough. */
export function classifyStatus(status: number, body: unknown): ShippingError {
  // A reply we can't parse may hide a success: retry, and let findExisting
  // adopt whatever was created rather than assuming nothing was.
  if ((body as { malformed?: boolean } | null)?.malformed) return TRANSIENT(`Shiprocket sent an unreadable reply (HTTP ${status}).`, "MALFORMED");
  const message = describe(body) || `Shiprocket HTTP ${status}`;
  if (status === 401 || status === 403) return PERMANENT(message, "AUTH");
  if (status === 429 || status >= 500) return TRANSIENT(message);
  return { ...PERMANENT(message), httpStatus: status };
}

export function describe(body: unknown): string {
  const b = body as { message?: string; errors?: Record<string, string[]> } | null;
  if (!b) return "";
  const errs = b.errors ? Object.values(b.errors).flat().join("; ") : "";
  return [b.message, errs].filter(Boolean).join(" — ");
}

export function trackingUrl(awb: string): string {
  return env.SHIPROCKET_TRACKING_URL_TEMPLATE.replace("{awb}", encodeURIComponent(awb));
}
