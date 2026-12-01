/**
 * Shows the configuration the local sandbox runs with, and proves it reaches
 * the Shiprocket requests — WITHOUT booking anything:
 *
 *   npx tsx scripts/check-local-config.ts
 *
 * Builds an order payload locally (no API call) and runs one read-only
 * serviceability check against the in-process Shiprocket mock. Real
 * credentials are replaced by fakes first; the network guard blocks any
 * outbound call.
 */
export {};

const { loadLocalConfig } = await import("./local-config.js");
const local = loadLocalConfig();
process.env.TEST_ENV_OVERRIDES = JSON.stringify(local.overrides);

await import("../test/helpers/env.js");
const { blocked, outbound } = await import("../test/helpers/net.js");
const { env } = await import("../src/config/env.js");
const { buildShiprocketOrder } = await import("../src/lib/shipping/providers/shiprocket/payload.js");
const { checkServiceability } = await import("../src/lib/shipping/providers/shiprocket/courier.js");
const { getShiprocketMock } = await import("../src/lib/shipping/providers/shiprocket/transport.js");
const { buildPackage } = await import("../src/lib/shipping/package.js");

const packed = buildPackage([{ title: "Trouser", quantity: 1, weightG: 500 }]);
if (!packed.ok) throw new Error(packed.errors.join(" "));

const built = buildShiprocketOrder({
  orderId: "LOCAL-CONFIG-CHECK",
  shipTo: { name: "Config Check", phone: "9876543210", line1: "1 Test Street", city: "Ahmedabad", state: "Gujarat", pincode: "380009", country: "India" },
  email: "config.check@example.test",
  paymentMode: "prepaid",
  items: [{ title: "Trouser", quantity: 1, sku: "CHECK-32", unitPrice: 1999 }],
  itemsTotal: 1999,
  discount: 0,
  shippingCharges: 0,
  payable: 1999,
  weightG: packed.pkg.weightG,
  dimensionsCm: packed.pkg.dimensionsCm,
});

const svc = await checkServiceability({ deliveryPincode: "380009", cod: false, weightG: packed.pkg.weightG, dimensionsCm: packed.pkg.dimensionsCm });
const query = getShiprocketMock().calls.find((c) => c.path === "/v1/external/courier/serviceability/")?.query;

console.log(JSON.stringify({
  loadedFrom: local.sources,
  mode: env.SHIPROCKET_MODE,
  config: { SHIPROCKET_PICKUP_LOCATION: env.SHIPROCKET_PICKUP_LOCATION, SHIPROCKET_PICKUP_PINCODE: env.SHIPROCKET_PICKUP_PINCODE },
  orderPayload: built.ok ? { pickup_location: built.payload.pickup_location, length: built.payload.length, breadth: built.payload.breadth, height: built.payload.height, weight: built.payload.weight } : { errors: built.errors },
  serviceabilityQuery: { pickup_postcode: query?.pickup_postcode, delivery_postcode: query?.delivery_postcode, weight: query?.weight },
  serviceable: svc.serviceable,
  shiprocketCallsMade: getShiprocketMock().calls.map((c) => `${c.method} ${c.path} (mock)`),
  bookingsCreated: getShiprocketMock().orders.size,
  network: { outbound: outbound.length, blocked: blocked.length },
}, null, 2));
