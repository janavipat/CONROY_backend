import "./helpers/env.js";
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { stubHost, json, outbound, resetNet } from "./helpers/net.js";
import { newWorld, type World } from "./helpers/world.js";
import {
  __liveTransportForTests,
  __resetShiprocketTokenForTests,
  __setShiprocketTransportForTests,
  tokenExpiry,
} from "../src/lib/shipping/providers/shiprocket/transport.js";
import { shiprocketProvider } from "../src/lib/shipping/providers/shiprocket/index.js";
import { createShipmentForOrder } from "../src/services/shipping/createShipment.js";

/**
 * The LIVE transport (login, token cache/expiry, retries, error handling)
 * exercised against a stubbed Shiprocket host — never the real API.
 */

const HOST = "shiprocket-api.test";
const live = __liveTransportForTests();
let w: World;

function jwt(expSecondsFromNow: number): string {
  const b = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b({ alg: "HS256" })}.${b({ exp: Math.floor(Date.now() / 1000) + expSecondsFromNow })}.sig`;
}

type Route = (req: { method: string; path: string; auth: string | null; body: string }) => Response | Promise<Response>;
function install(route: Route) {
  stubHost(HOST, (req) => route({ method: req.method, path: req.url.pathname, auth: req.headers.get("authorization"), body: req.body }));
}
const logins = () => outbound.filter((r) => r.url.host === HOST && r.url.pathname === "/v1/external/auth/login").length;
const calls = (p: string) => outbound.filter((r) => r.url.host === HOST && r.url.pathname === p).length;

beforeEach(() => {
  w = newWorld();
  __resetShiprocketTokenForTests();
  resetNet();
});
afterEach(() => __setShiprocketTransportForTests(null));

test("logs in once, reuses the cached token, sends it as Bearer", async () => {
  const token = jwt(10 * 86_400);
  install(({ path, auth }) => (path.endsWith("/auth/login") ? json({ token }) : json({ ok: true, auth })));
  const a = await live({ method: "GET", path: "/v1/external/x" });
  const b = await live({ method: "GET", path: "/v1/external/x" });
  assert.equal(logins(), 1);
  assert.equal((a.body as { auth: string }).auth, `Bearer ${token}`);
  assert.equal(b.status, 200);
});

test("token expiry: honours the JWT exp (minus a safety margin); expired → re-login", async () => {
  const now = Date.now();
  assert.ok(tokenExpiry(jwt(3_600 * 24), now) < now + 24 * 3_600_000);
  assert.equal(tokenExpiry(jwt(-60), now), now, "already expired");
  assert.equal(tokenExpiry("not-a-jwt", now), now + 9 * 24 * 3_600_000, "documented 10-day validity, renewed a day early");

  let n = 0;
  install(({ path }) => (path.endsWith("/auth/login") ? json({ token: n++ === 0 ? jwt(-60) : jwt(86_400) }) : json({ ok: true })));
  await live({ method: "GET", path: "/v1/external/x" });
  await live({ method: "GET", path: "/v1/external/x" });
  assert.equal(logins(), 2, "the expired token was not reused");
});

test("401 on a call → one re-login and one retry", async () => {
  let first = true;
  install(({ path }) => {
    if (path.endsWith("/auth/login")) return json({ token: jwt(86_400) });
    if (first) {
      first = false;
      return json({ message: "Token expired" }, 401);
    }
    return json({ ok: true });
  });
  const res = await live({ method: "POST", path: "/v1/external/orders/cancel", body: { ids: [1] } });
  assert.equal(res.status, 200);
  assert.equal(logins(), 2);
});

test("rate limit (429) and 5xx: read-only GETs are retried; writes are never retried in-call", async () => {
  let gets = 0;
  install(({ path, method }) => {
    if (path.endsWith("/auth/login")) return json({ token: jwt(86_400) });
    if (method === "GET") return ++gets < 3 ? json({ message: "Too Many Attempts." }, 429) : json({ ok: true });
    return json({ message: "Server Error" }, 500);
  });
  const g = await live({ method: "GET", path: "/v1/external/courier/serviceability/" });
  assert.equal(g.status, 200);
  assert.equal(gets, 3);
  const p = await live({ method: "POST", path: "/v1/external/orders/create/adhoc", body: {} });
  assert.equal(p.status, 500);
  assert.equal(calls("/v1/external/orders/create/adhoc"), 1, "a write is not repeated blindly");
});

test("timeouts/network errors become retryable errors (never a crash)", async () => {
  install(({ path }) => {
    if (path.endsWith("/auth/login")) return json({ token: jwt(86_400) });
    throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
  });
  __setShiprocketTransportForTests(live);
  const t = await shiprocketProvider.trackShipment({ waybill: "AWB1" });
  assert.equal(t.ok, false);
  assert.equal(t.error?.classification, "transient");
});

test("authentication failure (bad API user) is permanent, not retried forever", async () => {
  install(({ path }) => (path.endsWith("/auth/login") ? json({ message: "Invalid email and password combination" }, 403) : json({ ok: true })));
  __setShiprocketTransportForTests(live);
  const t = await shiprocketProvider.trackShipment({ waybill: "AWB1" });
  assert.equal(t.ok, false);
  assert.equal(t.error?.classification, "permanent");
  assert.equal(t.error?.code, "AUTH");
});

test("malformed (non-JSON) reply to a booking is retryable, and the retry adopts what was created", async () => {
  let created = false;
  install(({ path, method }) => {
    if (path.endsWith("/auth/login")) return json({ token: jwt(86_400) });
    if (path.endsWith("/courier/serviceability/")) return json({ data: { available_courier_companies: [{ courier_company_id: 51, courier_name: "Xpressbees Surface", rate: 61, cod: 1, blocked: 0 }], recommended_courier_company_id: 51 } });
    if (path.endsWith("/orders/create/adhoc")) {
      created = true;
      return new Response("<html>502 Bad Gateway</html>", { status: 200 });
    }
    if (path === "/v1/external/orders" && method === "GET") {
      return json({ data: created ? [{ id: 777, channel_order_id: orderId, status: "NEW", shipments: [{ id: 888, awb: "", courier: "" }] }] : [] });
    }
    if (path.endsWith("/courier/assign/awb")) return json({ awb_assign_status: 1, response: { data: { awb_code: "AWB777", courier_name: "Xpressbees Surface", courier_company_id: 51 } } });
    if (path.endsWith("/courier/generate/label")) return json({ label_created: 1, label_url: "https://x/label.pdf" });
    return json({ message: "unexpected" }, 404);
  });
  __setShiprocketTransportForTests(live);
  const order = w.seedOrder();
  const orderId = order.id as string;

  const first = await createShipmentForOrder(orderId, { provider: "shiprocket" });
  assert.equal(first.ok, false);
  assert.equal(first.classification, "transient");

  const second = await createShipmentForOrder(orderId);
  assert.equal(second.ok, true, second.message);
  assert.equal(calls("/v1/external/orders/create/adhoc"), 1, "no second Shiprocket order");
  assert.equal(w.db.rows("shipments")[0].provider_order_id, "777");
});
