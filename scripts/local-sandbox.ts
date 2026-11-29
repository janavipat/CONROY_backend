/**
 * A local backend for looking at the admin panel without touching anything
 * real:
 *
 *   npx tsx scripts/local-sandbox.ts        (or: npm run sandbox:local)
 *
 * In-memory database (seeded with one complete end-to-end Shiprocket order,
 * one order not yet booked and one historical Delhivery order), the
 * Shiprocket mock, simulated WhatsApp, network guard on. Every credential in
 * the committed .env is replaced by a fake before configuration is read.
 *
 * Admin key: "test-admin-key". Port: SANDBOX_PORT (4600). Frontend origin
 * allowed by CORS: SANDBOX_ORIGIN (http://localhost:3013).
 */
export {}; // a module (top-level await), though every import is dynamic

const PORT = Number(process.env.SANDBOX_PORT ?? 4600);
const ORIGIN = process.env.SANDBOX_ORIGIN ?? "http://localhost:3013";
process.env.TEST_ENV_OVERRIDES = JSON.stringify({
  CORS_ORIGINS: ORIGIN,
  SHIPROCKET_MOCK_ASSET_BASE: `http://localhost:${PORT}/api`,
});

// Dynamic imports keep this order: the fake environment is applied first.
await import("../test/helpers/env.js");
const { newWorld, startServer } = await import("../test/helpers/world.js");
const { runLocalE2E } = await import("../test/helpers/e2eFlow.js");
const { createApp } = await import("../src/app.js");

// Seed by running the real flow once on a throwaway listener.
const seeder = await startServer();
const w = newWorld();
// The storefront pages the admin build also renders need a product image;
// a picture already in the frontend's own public folder, nothing external.
for (const p of w.db.table("products")) {
  Object.assign(p, { images: [{ src: "/brand/hero.jpg", alt: String(p.title), position: 0 }], collections: [], category: "Linen", product_type: "Linen", tagline: "", description: "", details: [], rating: 0, review_count: 0 });
}
const e2e = await runLocalE2E(seeder.url, w);
await seeder.close();

// An order waiting to be booked (to try "Book with Shiprocket").
w.seedOrder({ subtotal: 1699, discount: 0 }, [
  { product_handle: "twill-navy", title: "Men's Navy Blue Cotton Twill", size: "32", fit: "Straight fit", price: 1699, quantity: 1 },
]);

// A historical Delhivery order, delivered before the switch.
const old = w.seedOrder({ fulfillment_status: "Delivered", created_at: "2026-09-01T09:00:00.000Z" });
const [shipment] = w.db.seed("shipments", [
  { order_id: old.id, ref_no: old.id, provider: "delhivery", waybill: "DLV0000123", status: "Delivered", declared_g: 650, create_response: { success: true } },
]);
w.db.seed("shipment_events", [
  { shipment_id: shipment.id, waybill: "DLV0000123", status: "Manifested", occurred_at: "2026-09-01T10:00:00.000Z", provider: "delhivery", payload: {} },
  { shipment_id: shipment.id, waybill: "DLV0000123", status: "Delivered", occurred_at: "2026-09-04T10:00:00.000Z", provider: "delhivery", payload: {} },
]);

createApp().listen(PORT, "127.0.0.1", () => {
  console.log(`Local sandbox API on http://localhost:${PORT}/api — admin key "test-admin-key"`);
  console.log(`End-to-end order: ${e2e.orderId} (${e2e.finalOrder.fulfillment_status})`);
});
