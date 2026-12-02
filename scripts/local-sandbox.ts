/**
 * A local backend for looking at the admin panel without touching anything
 * real (except, once configured, read-only Shiprocket):
 *
 *   npx tsx scripts/local-sandbox.ts        (or: npm run sandbox:local)
 *
 * In-memory database, simulated WhatsApp, network guard on. Every credential
 * in the committed .env is replaced by a fake before configuration is read.
 *
 * Shiprocket:
 *  - no credentials file → the in-process mock, and the sandbox is seeded
 *    with one complete end-to-end order (simulated booking);
 *  - ~/.conroy/shiprocket.local.env present → the REAL API, read-only: the
 *    login and approved GETs only, booking and pickup disabled, and no
 *    seeded order (nothing is booked at startup).
 *
 * Admin key: "test-admin-key". Port: SANDBOX_PORT (4600). Frontend origin
 * allowed by CORS: SANDBOX_ORIGIN (http://localhost:3013).
 */
export {}; // a module (top-level await), though every import is dynamic

const PORT = Number(process.env.SANDBOX_PORT ?? 4600);
const ORIGIN = process.env.SANDBOX_ORIGIN ?? "http://localhost:3013";

// Local packaging, pickup and (optional) Shiprocket credentials.
const { loadLocalConfig } = await import("./local-config.js");
const local = loadLocalConfig();

// --create-one-order: the real Shiprocket account may receive ONE order
// record (POST /orders/create/adhoc), held until its exact payload is
// approved. AWB, label, pickup and manifest stay blocked.
const createOneOrder = process.argv.includes("--create-one-order");
if (createOneOrder) {
  if (local.shiprocket !== "live-readonly") throw new Error("--create-one-order needs the Shiprocket credentials file.");
  local.overrides.SHIPROCKET_LIVE_ORDER_CREATE_ENABLED = "true";
}

process.env.TEST_ENV_OVERRIDES = JSON.stringify({
  CORS_ORIGINS: ORIGIN,
  // The storefront never sends a customer session token (it has no
  // Authorization header), so "enforce" (the test-suite default) refuses
  // every checkout with 401. "soft" accepts requests without a session, as
  // the storefront needs, and still rejects a tampered or expired one.
  CUSTOMER_AUTH_MODE: "soft",
  SHIPROCKET_MOCK_ASSET_BASE: `http://localhost:${PORT}/api`,
  ...local.overrides,
});

// Dynamic imports keep this order: the fake environment is applied first.
await import("../test/helpers/env.js");
delete process.env.TEST_ENV_OVERRIDES; // applied; don't hand it to anything else
const { newWorld, startServer } = await import("../test/helpers/world.js");
const { allowPassThrough, json } = await import("../test/helpers/net.js");
const { runLocalE2E } = await import("../test/helpers/e2eFlow.js");
const { createApp } = await import("../src/app.js");
const { env } = await import("../src/config/env.js");
const { isAllowedShiprocketRequest, SHIPROCKET_HOST, CREATE_ORDER_PATH } = await import("./shiprocket-readonly.js");
const { decideCreateOrder, recordCreateReply } = await import("./shiprocket-order-approval.js");

const live = local.shiprocket === "live-readonly";
if (live) {
  // Belt and braces: the backend already refuses writes while booking is
  // disabled; this refuses anything but the login and approved GETs before
  // it can leave the machine.
  if (env.shiprocketLiveBookingAllowed || env.shiprocketPickupEnabled) {
    throw new Error("Refusing to start: live booking/pickup must stay disabled in the local sandbox.");
  }
  if (createOneOrder !== env.shiprocketLiveOrderCreateAllowed) throw new Error("Order-creation flag mismatch.");
  allowPassThrough(SHIPROCKET_HOST, (req) => {
    if (!isAllowedShiprocketRequest(req.method, req.url.pathname, { allowCreateOrder: createOneOrder })) {
      return json({ message: `Blocked by the local guard: ${req.method} ${req.url.pathname}` }, 403);
    }
    if (req.method === "POST" && req.url.pathname === CREATE_ORDER_PATH) {
      const d = decideCreateOrder(req.body);
      if (d.action === "send") {
        console.log(`Shiprocket: SENDING the approved order payload ${d.sha.slice(0, 12)}… (one order only)`);
        return null;
      }
      console.log(`Shiprocket: create-order request ${d.action === "hold" ? "HELD" : "REFUSED"} — ${d.reason}`);
      return json({ message: d.reason }, 409);
    }
    return null;
  }, (req, status, bodyText) => {
    if (req.method !== "POST" || req.url.pathname !== CREATE_ORDER_PATH) return;
    const outcome = recordCreateReply(status, bodyText);
    console.log(`Shiprocket: create-order reply HTTP ${status} — ${outcome === "released" ? "REJECTED by Shiprocket, nothing created; the one-order slot is released (a corrected payload needs a new approval)" : "recorded; no further orders allowed"}`);
  });
}

const w = newWorld();
// The storefront pages the admin build also renders need a product image;
// a picture already in the frontend's own public folder, nothing external.
for (const p of w.db.table("products")) {
  Object.assign(p, { images: [{ src: "/brand/hero.jpg", alt: String(p.title), position: 0 }], collections: [], category: "Linen", product_type: "Linen", tagline: "", description: "", details: [], rating: 0, review_count: 0 });
}

// The local catalogue (local-data/products.json — gitignored), when present:
// CONROY's real products as local rows. Local only; never written anywhere else.
const fs = await import("node:fs");
const catalogue = new URL("../local-data/products.json", import.meta.url);
if (fs.existsSync(catalogue)) {
  const rows = JSON.parse(fs.readFileSync(catalogue, "utf8")) as Record<string, unknown>[];
  const products = w.db.table("products");
  // One-order mode: the real catalogue ONLY (every product 500 g) — the test
  // fixtures (other weights) must not be orderable on the website.
  if (createOneOrder) products.splice(0, products.length);
  for (const row of rows) {
    const at = products.findIndex((p) => p.handle === row.handle);
    if (at >= 0) products.splice(at, 1, row);
    else products.push(row);
  }
  console.log(`Local catalogue loaded: ${rows.length} products from local-data/products.json`);
}

// One-order mode: a persistent LOCAL store (local-data/sandbox-store.json,
// gitignored). Orders, their items, shipments, jobs, accounts and addresses
// survive a restart unchanged — same ids, same created_at, so the same
// Shiprocket payload — never recreated. Saved after every write request.
// (products are not stored: they come from the local catalogue.)
const storeFile = new URL("../local-data/sandbox-store.json", import.meta.url);
const legacyCarryover = new URL("../local-data/carryover-orders.json", import.meta.url);
const NOT_STORED = new Set(["products"]);
function saveStore(): void {
  if (!createOneOrder) return;
  const tables: Record<string, unknown[]> = {};
  for (const [name, rows] of w.db.tables) if (!NOT_STORED.has(name) && rows.length) tables[name] = rows;
  const tmp = new URL("../local-data/sandbox-store.json.tmp", import.meta.url);
  fs.writeFileSync(tmp, JSON.stringify({ _note: "Local sandbox store (one-order mode). Local only, gitignored.", savedAt: new Date().toISOString(), tables }, null, 2));
  fs.renameSync(tmp, storeFile);
}
if (createOneOrder) {
  const source = fs.existsSync(storeFile) ? storeFile : fs.existsSync(legacyCarryover) ? legacyCarryover : null;
  if (source) {
    const saved = JSON.parse(fs.readFileSync(source, "utf8")) as { tables?: Record<string, Record<string, unknown>[]>; orders?: Record<string, unknown>[]; order_items?: Record<string, unknown>[] };
    const tables = saved.tables ?? { orders: saved.orders ?? [], order_items: saved.order_items ?? [] };
    for (const [name, rows] of Object.entries(tables)) {
      if (NOT_STORED.has(name)) continue;
      w.db.table(name).splice(0, w.db.table(name).length);
      w.db.seed(name, rows);
    }
    console.log(`Local store loaded (${source === storeFile ? "sandbox-store.json" : "carryover-orders.json"}): orders ${(tables.orders ?? []).map((o) => o.id).join(", ") || "none"}`);
    saveStore();
    if (source === legacyCarryover) fs.renameSync(legacyCarryover, new URL("../local-data/carryover-orders.migrated.json", import.meta.url));
  }
}
// Background work (the booking job fired at checkout) can finish after its
// request did: save on a short timer too.
if (createOneOrder) setInterval(() => {
  try {
    saveStore();
  } catch (err) {
    console.error("Local store save failed:", err);
  }
}, 5000).unref();

// With the mock only: one complete end-to-end order (simulated booking).
let seeded = "none (real Shiprocket, read-only: nothing is booked at startup)";
if (!live) {
  const seeder = await startServer();
  const e2e = await runLocalE2E(seeder.url, w);
  await seeder.close();
  seeded = `${e2e.orderId} (${e2e.finalOrder.fulfillment_status})`;
}

// Sample orders — not in one-order mode, where the only order in the local
// database should be the one placed on the website.
if (!createOneOrder) {
// An order waiting to be booked.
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
}

const { parsePackagingConfig, buildPackage } = await import("../src/lib/shipping/package.js");
const boxes = parsePackagingConfig();
console.log(`Local config from: ${local.sources.join(", ") || "test fixtures only"}`);
console.log(
  `Shiprocket: ${
    !live
      ? "in-process mock"
      : createOneOrder
        ? "REAL API — ONE order record, held for approval (login, approved GETs, create-order; AWB/label/pickup/manifest disabled)"
        : "REAL API, read-only (login + approved GETs; booking and pickup disabled)"
  }`,
);
console.log(`Packaging: ${boxes.bagWeightG === null ? "plastic bag weight NOT configured" : `bag ${boxes.bagWeightG} g`}; measured parcels for ${Object.keys(boxes.parcels).join(", ") || "no"} bag count(s)${boxes.errors.length ? ` ERRORS: ${boxes.errors.join(" ")}` : ""}`);
console.log(`Pickup: location "${env.SHIPROCKET_PICKUP_LOCATION}", PIN ${env.SHIPROCKET_PICKUP_PINCODE}`);

// Admin review of the held Shiprocket order (one-order mode), in front of the app:
//   GET  /api/local/shiprocket/pending   — the exact payload, field checks, duplicate check
//   POST /api/local/shiprocket/approve   — { sha } approves exactly that payload (sends nothing)
// Both need the admin key (x-admin-key).
const express = (await import("express")).default;
const { approvalState, approvePending, validatePayload } = await import("./shiprocket-order-approval.js");
const { activeProvider } = await import("../src/lib/shipping/registry.js");
const outer = express();
// Persist the local store after every write request (one-order mode).
outer.use((req, res, next) => {
  if (req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS") res.on("finish", () => {
    try {
      saveStore();
    } catch (err) {
      console.error("Local store save failed:", err);
    }
  });
  next();
});
const adminOnly = (req: import("express").Request, res: import("express").Response, next: () => void) => {
  if (req.get("x-admin-key") !== env.ADMIN_KEY) {
    res.status(401).json({ ok: false, error: "Admin key required." });
    return;
  }
  next();
};
outer.get("/api/local/shiprocket/pending", adminOnly, async (_req, res) => {
  const state = approvalState();
  // The held/sent order, otherwise the most recent order on the website.
  const latest = [...w.db.rows("orders")].sort((x, y) => String(y.created_at).localeCompare(String(x.created_at)))[0];
  const orderId = state.sent?.orderId ?? state.pending?.orderId ?? (latest?.id as string | undefined);
  const order = orderId ? w.db.rows("orders").find((o) => o.id === orderId) ?? null : null;
  const shipment = orderId ? w.db.rows("shipments").find((r) => r.order_id === orderId) ?? null : null;
  // Read-only GET /orders?search=<order id> on the real account.
  const existingInShiprocket = orderId && live ? await activeProvider().findExisting?.(orderId).catch(() => null) : null;
  const items = order ? w.db.rows("order_items").filter((i) => i.order_id === order.id) : [];
  const weights = new Map(w.db.rows("products").map((p) => [String(p.handle), p.weight_g as number | null]));
  const packed = buildPackage(items.map((i) => ({ title: String(i.title), quantity: Number(i.quantity), weightG: weights.get(String(i.product_handle)) ?? null })));
  const box = packed.ok ? packed.pkg : null;
  // Read-only courier serviceability for the order's delivery PIN (the PIN check).
  let serviceability: unknown = null;
  if (order && live && box) {
    const svc = await activeProvider().checkServiceability({
      deliveryPincode: String(order.ship_pincode ?? ""),
      cod: order.status === "cod_pending",
      weightG: box.weightG,
      dimensionsCm: box.dimensionsCm,
    });
    // Shiprocket answers an unknown PIN with HTTP 200 and { status: 404, message: "Invalid Pincode: …" }.
    const reply = svc.raw as { status?: number; message?: string } | null;
    serviceability = svc.ok && svc.serviceable
      ? { pincode: order.ship_pincode, valid: true, cod: order.status === "cod_pending", codAvailable: svc.codAvailable, couriers: svc.couriers?.length ?? 0, recommended: svc.couriers?.find((c) => c.courierId === svc.recommendedCourierId)?.courierName ?? null }
      : { pincode: order.ship_pincode, valid: false, error: svc.error?.message ?? reply?.message ?? "No courier serves this PIN code." };
  }
  const lastError = String(shipment?.last_error ?? "");
  const status = shipment?.provider_order_id
    ? "Shiprocket Order Created"
    : /already sent|no further orders/i.test(lastError)
      ? "Duplicate Prevented"
      : state.sent
        ? "Failed"
        : state.pending
          ? state.approved?.sha === state.pending.sha
            ? "Approved — ready to send"
            : "Awaiting Shiprocket Approval"
          : shipment?.status === "failed" && lastError
            ? "Failed"
            : order
              ? "Local Order Created"
              : "No order";
  res.json({
    ok: true,
    status,
    mode: {
      shiprocketMode: env.SHIPROCKET_MODE,
      orderCreateEnabled: env.shiprocketLiveOrderCreateAllowed,
      liveBookingEnabled: env.shiprocketLiveBookingAllowed,
      pickupEnabled: env.shiprocketPickupEnabled,
    },
    localOrder: order
      ? { id: order.id, status: order.status, created_at: order.created_at, subtotal: order.subtotal, discount: order.discount, email: order.email, ship: { name: order.ship_name, phone: order.ship_phone, line1: order.ship_line1, line2: order.ship_line2, city: order.ship_city, state: order.ship_state, pincode: order.ship_pincode, country: order.ship_country }, items: (order.items as unknown[] | undefined) ?? w.db.rows("order_items").filter((i) => i.order_id === order.id) }
      : null,
    localShipment: shipment
      ? {
          status: shipment.status,
          stage: shipment.stage,
          shiprocket_order_id: shipment.provider_order_id ?? null,
          shiprocket_shipment_id: shipment.provider_shipment_id ?? null,
          waybill: shipment.waybill ?? null,
          parcel: shipment.declared_g ? { weightG: shipment.declared_g, cm: [shipment.package_length_cm, shipment.package_breadth_cm, shipment.package_height_cm], box: shipment.package_box } : null,
          last_error: shipment.last_error ?? null,
        }
      : null,
    packaging: box ?? (packed.ok ? null : { errors: packed.errors }),
    serviceability,
    pending: state.pending,
    validation: state.pending && box
      ? validatePayload(state.pending.payload, {
          pickupLocation: env.SHIPROCKET_PICKUP_LOCATION,
          parcel: { weightG: box.weightG, lengthCm: box.dimensionsCm.length, breadthCm: box.dimensionsCm.breadth, heightCm: box.dimensionsCm.height, label: box.boxCode },
        })
      : null,
    approved: state.approved,
    sent: state.sent,
    existingInShiprocket: existingInShiprocket
      ? { providerOrderId: existingInShiprocket.providerOrderId, providerShipmentId: existingInShiprocket.providerShipmentId, waybill: existingInShiprocket.waybill ?? null, stage: existingInShiprocket.stage }
      : null,
  });
});
// Corrects the delivery address of the EXISTING local order (same order id —
// nothing is recreated), with values the customer supplied. Only before
// anything was sent to Shiprocket.
outer.post("/api/local/orders/:id/address", adminOnly, express.json(), (req, res) => {
  if (approvalState().sent) {
    res.status(409).json({ ok: false, error: "An order was already sent to Shiprocket; the address can no longer be changed here." });
    return;
  }
  // table(), not rows(): rows() returns copies — the change must land on the stored row.
  const order = w.db.table("orders").find((o) => o.id === req.params.id);
  if (!order) {
    res.status(404).json({ ok: false, error: "Order not found." });
    return;
  }
  const allowed = ["line1", "line2", "city", "state", "pincode"] as const;
  const patch: Record<string, string> = {};
  for (const k of allowed) if (typeof req.body?.[k] === "string" && req.body[k].trim()) patch[`ship_${k}`] = req.body[k].trim();
  if (patch.ship_pincode && !/^[1-9]\d{5}$/.test(patch.ship_pincode)) {
    res.status(422).json({ ok: false, error: "PIN code must be 6 digits." });
    return;
  }
  if (!Object.keys(patch).length) {
    res.status(422).json({ ok: false, error: "Nothing to change (line1, line2, city, state, pincode)." });
    return;
  }
  const before = Object.fromEntries(Object.keys(patch).map((k) => [k, order[k]]));
  Object.assign(order, patch);
  order.shipping_address = [order.ship_line1, order.ship_line2, order.ship_city, `${order.ship_state} ${order.ship_pincode}`].filter(Boolean).join(", ") + (order.ship_phone ? `. Ph: ${String(order.ship_phone).replace(/^\+91/, "")}` : "");
  console.log(`Local order ${order.id}: delivery address corrected (${Object.keys(patch).join(", ")})`);
  res.json({ ok: true, before, after: patch });
});
outer.post("/api/local/shiprocket/approve", adminOnly, express.json(), (req, res) => {
  const r = approvePending(String(req.body?.sha ?? ""));
  res.status(r.ok ? 200 : 409).json(r);
});
outer.use(createApp());

outer.listen(PORT, "127.0.0.1", () => {
  console.log(`Local sandbox API on http://localhost:${PORT}/api — admin key "test-admin-key"`);
  console.log(`Seeded end-to-end order: ${seeded}`);
});
