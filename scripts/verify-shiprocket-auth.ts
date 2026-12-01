/**
 * Verifies the local Shiprocket API user against the REAL Shiprocket API —
 * read-only. It creates nothing: no order, AWB, label, pickup or shipment.
 *
 *   npm run shiprocket:verify-auth
 *
 * Calls exactly:
 *   1. POST /v1/external/auth/login                  (the login)
 *   2. GET  /v1/external/settings/company/pickup     (pickup locations)
 *   3. GET  /v1/external/courier/serviceability/     (couriers + rates, one parcel)
 *
 * Credentials come from ~/.conroy/shiprocket.local.env (scripts/local-config.ts)
 * and are never printed: the output is pass/fail, pickup nicknames with their
 * PIN codes, and the number of couriers.
 */
export {};

const { loadLocalConfig, CREDENTIALS_PATH } = await import("./local-config.js");
const local = loadLocalConfig();
if (local.shiprocket !== "live-readonly") {
  console.error(`No Shiprocket credentials file at ${CREDENTIALS_PATH} — create it first (see the setup instructions).`);
  process.exit(2);
}
process.env.TEST_ENV_OVERRIDES = JSON.stringify(local.overrides);

await import("../test/helpers/env.js");
delete process.env.TEST_ENV_OVERRIDES;
const { allowPassThrough, json, outbound, blocked } = await import("../test/helpers/net.js");
const { isAllowedShiprocketRequest, SHIPROCKET_HOST } = await import("./shiprocket-readonly.js");
const { env } = await import("../src/config/env.js");
const { call, isError, describe } = await import("../src/lib/shipping/providers/shiprocket/common.js");
const { checkServiceability } = await import("../src/lib/shipping/providers/shiprocket/courier.js");
const { buildPackage } = await import("../src/lib/shipping/package.js");

if (env.SHIPROCKET_MODE !== "live" || env.shiprocketLiveBookingAllowed || env.shiprocketPickupEnabled) {
  console.error("Refusing to run: expected live mode with booking and pickup disabled.");
  process.exit(2);
}
allowPassThrough(SHIPROCKET_HOST, (req) =>
  isAllowedShiprocketRequest(req.method, req.url.pathname) ? null : json({ message: "Blocked by the local read-only guard" }, 403),
);

const report: Record<string, unknown> = { mode: "live, read-only (booking and pickup disabled)" };

// 1 + 2: the pickup list (logs in first).
const pickup = await call<{ data?: { shipping_address?: { pickup_location?: string; pin_code?: string | number; city?: string; state?: string }[] } }>({
  method: "GET",
  path: "/v1/external/settings/company/pickup",
});
if (isError(pickup)) {
  report.login = `FAILED — ${pickup.error.message}`;
} else if (pickup.status !== 200) {
  report.login = pickup.status === 401 || pickup.status === 403 ? `FAILED — HTTP ${pickup.status}` : "ok";
  report.pickupLocations = `could not read (HTTP ${pickup.status}${describe(pickup.body) ? `: ${describe(pickup.body)}` : ""})`;
} else {
  report.login = "ok";
  const locations = (pickup.body?.data?.shipping_address ?? []).map((a) => ({
    nickname: a.pickup_location,
    pin: String(a.pin_code ?? ""),
    city: a.city,
    state: a.state,
  }));
  report.pickupLocations = locations;
  const configured = locations.find((l) => l.nickname === env.SHIPROCKET_PICKUP_LOCATION);
  report.configuredPickup = configured
    ? `found "${configured.nickname}" — PIN ${configured.pin}${configured.pin === env.SHIPROCKET_PICKUP_PINCODE ? " (matches)" : ` (configured ${env.SHIPROCKET_PICKUP_PINCODE} — MISMATCH)`}`
    : `NOT FOUND — "${env.SHIPROCKET_PICKUP_LOCATION}" is not a pickup nickname on this account`;
}

// 3: serviceability for one 1-trouser parcel (temporary test packaging).
if (report.login === "ok") {
  const packed = buildPackage([{ title: "Trouser", quantity: 1, weightG: 500 }]);
  if (packed.ok) {
    const svc = await checkServiceability({ deliveryPincode: "380009", cod: false, weightG: packed.pkg.weightG, dimensionsCm: packed.pkg.dimensionsCm });
    report.serviceability = svc.ok
      ? { from: env.SHIPROCKET_PICKUP_PINCODE, to: "380009", parcelKg: packed.pkg.weightG / 1000, couriers: svc.couriers?.length ?? 0, recommended: svc.couriers?.find((c) => c.courierId === svc.recommendedCourierId)?.courierName ?? null }
      : `FAILED — ${svc.error?.message}`;
  }
}

report.requestsSent = outbound.map((r) => `${r.method} ${r.url.pathname}`);
report.requestsBlocked = blocked.length;
console.log(JSON.stringify(report, null, 2));
