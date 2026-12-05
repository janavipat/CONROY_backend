import "./helpers/env-production-defaults.js";
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { newWorld, startServer, api, type World } from "./helpers/world.js";
import { outbound } from "./helpers/net.js";

/**
 * Admin order API contract (production configuration): every order carries
 * the default courier for NEW shipments (defaultProvider / defaultProviderLabel),
 * and an order with a shipment also carries the courier that actually holds
 * it (shipment.provider / shipment.providerLabel). Reading makes no courier call.
 */

let server: Awaited<ReturnType<typeof startServer>>;
let w: World;
const admin = { "x-admin-key": "test-admin-key" };
before(async () => (server = await startServer()));
after(async () => server.close());
beforeEach(() => {
  w = newWorld();
});

function withShipment(provider: string | null, waybill: string | null) {
  const order = w.seedOrder({ fulfillment_status: waybill ? "Manifested" : "Pending" });
  w.db.seed("shipments", [{ order_id: order.id, ref_no: order.id, provider, waybill, status: waybill ? "Manifested" : "pending" }]);
  return order;
}

test("list + detail: default courier on every order; actual courier per shipment", async () => {
  const plain = w.seedOrder({ fulfillment_status: "Pending" });
  const dlv = withShipment("delhivery", "DLV0000001");
  const sr = withShipment("shiprocket", "SR0000001");
  const legacy = withShipment(null, "DLV0000002"); // predates the provider column
  const odd = withShipment("unknown-courier", null);

  const list = await api(server.url, "GET", "/admin/orders", { headers: admin });
  assert.equal(list.status, 200);
  const by = new Map((list.body.data as any[]).map((o) => [o.id, o]));
  for (const o of by.values()) {
    assert.equal(o.defaultProvider, "shiprocket");
    assert.equal(o.defaultProviderLabel, "Shiprocket");
  }
  assert.equal(by.get(plain.id).shipment, null);
  assert.deepEqual([by.get(dlv.id).shipment.provider, by.get(dlv.id).shipment.providerLabel], ["delhivery", "Delhivery"]);
  assert.deepEqual([by.get(sr.id).shipment.provider, by.get(sr.id).shipment.providerLabel], ["shiprocket", "Shiprocket"]);
  assert.deepEqual([by.get(legacy.id).shipment.provider, by.get(legacy.id).shipment.providerLabel], ["delhivery", "Delhivery"]);
  assert.equal(by.get(odd.id).shipment.provider, "delhivery", "unknown → Delhivery, as the registry dispatches it");

  const detail = await api(server.url, "GET", `/admin/orders/${sr.id}`, { headers: admin });
  assert.equal(detail.status, 200);
  assert.equal(detail.body.data.defaultProvider, "shiprocket");
  assert.equal(detail.body.data.shipment.provider, "shiprocket");
  assert.equal(outbound.length, 0, "no courier contacted");
});
