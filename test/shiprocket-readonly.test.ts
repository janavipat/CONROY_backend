import "./helpers/env-live.js"; // live + approved, booking DISABLED (read-only)
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { stubHost, allowPassThrough, json, outbound, blocked, resetNet } from "./helpers/net.js";
import { env } from "../src/config/env.js";
import { __liveTransportForTests, __resetShiprocketTokenForTests, ShiprocketWriteBlockedError } from "../src/lib/shipping/providers/shiprocket/transport.js";
import { call, isError } from "../src/lib/shipping/providers/shiprocket/common.js";
import { parseCredentials, loadShiprocketCredentials, loadLocalConfig, LIVE_READONLY_SETTINGS } from "../scripts/local-config.js";
import { isAllowedShiprocketRequest } from "../scripts/shiprocket-readonly.js";

/**
 * The local read-only Shiprocket setup: the credentials loader, the GET
 * allowlist and the write block. Entirely offline — fake credentials in temp
 * files, a stubbed Shiprocket host, and never the real API.
 */

const FAKE_EMAIL = "fake-api-user@example.test";
const FAKE_PASSWORD = "Fake-Secret-Value-9x!";
const dir = mkdtempSync(path.join(tmpdir(), "conroy-creds-test-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
let n = 0;
function credFile(text: string): string {
  const p = path.join(dir, `creds-${n++}.env`);
  writeFileSync(p, text, "utf8");
  return p;
}
/** No problem message may ever contain a credential value. */
function assertNoValues(messages: string[]) {
  for (const m of messages) {
    assert.ok(!m.includes(FAKE_PASSWORD), `password leaked into: ${m}`);
    assert.ok(!m.includes(FAKE_EMAIL), `email leaked into: ${m}`);
    assert.ok(!m.includes("prod-secret-xyz"), `other value leaked into: ${m}`);
  }
}

// ── credentials file ─────────────────────────────────────────────────────────

test("credentials: a valid two-line file loads (comments, blank lines, quotes, BOM, CRLF)", () => {
  const p = credFile(`﻿# Shiprocket API user\r\n\r\nSHIPROCKET_API_EMAIL=${FAKE_EMAIL}\r\nSHIPROCKET_API_PASSWORD="${FAKE_PASSWORD}"\r\n`);
  const r = loadShiprocketCredentials(p);
  assert.equal(r.status, "ok");
  if (r.status === "ok") {
    assert.equal(r.values.SHIPROCKET_API_EMAIL, FAKE_EMAIL);
    assert.equal(r.values.SHIPROCKET_API_PASSWORD, FAKE_PASSWORD);
  }
});

test("credentials: a missing file means mock mode, not an error", () => {
  assert.equal(loadShiprocketCredentials(path.join(dir, "does-not-exist.env")).status, "missing");
  const cfg = loadLocalConfig({ credentialsPath: path.join(dir, "does-not-exist.env") });
  assert.equal(cfg.shiprocket, "mock");
  assert.equal(cfg.overrides.SHIPROCKET_MODE, undefined);
  assert.equal(cfg.overrides.SHIPROCKET_API_PASSWORD, undefined);
});

test("credentials: any other key is refused (a stray production secret is never loaded)", () => {
  const { problems } = parseCredentials(`SHIPROCKET_API_EMAIL=${FAKE_EMAIL}\nSHIPROCKET_API_PASSWORD=${FAKE_PASSWORD}\nSUPABASE_SERVICE_ROLE_KEY=prod-secret-xyz\n`);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /SUPABASE_SERVICE_ROLE_KEY.*not allowed/);
  assertNoValues(problems);
});

test("credentials: duplicates, missing/empty keys, bad lines and a bad email are all reported — by key, never by value", () => {
  const cases: [string, RegExp][] = [
    [`SHIPROCKET_API_EMAIL=${FAKE_EMAIL}\nSHIPROCKET_API_EMAIL=${FAKE_EMAIL}\nSHIPROCKET_API_PASSWORD=${FAKE_PASSWORD}`, /more than once/],
    [`SHIPROCKET_API_EMAIL=${FAKE_EMAIL}`, /SHIPROCKET_API_PASSWORD is missing or empty/],
    [`SHIPROCKET_API_EMAIL=${FAKE_EMAIL}\nSHIPROCKET_API_PASSWORD=`, /SHIPROCKET_API_PASSWORD is missing or empty/],
    [`SHIPROCKET_API_EMAIL=${FAKE_EMAIL}\n${FAKE_PASSWORD}`, /line 2 is not KEY=VALUE/],
    [`SHIPROCKET_API_EMAIL=not-an-email\nSHIPROCKET_API_PASSWORD=${FAKE_PASSWORD}`, /does not look like an email/],
    [``, /SHIPROCKET_API_EMAIL is missing/],
  ];
  for (const [text, expected] of cases) {
    const { problems } = parseCredentials(text);
    assert.ok(problems.some((p) => expected.test(p)), `expected ${expected} in ${JSON.stringify(problems)}`);
    assertNoValues(problems);
  }
});

test("credentials: an invalid file stops the local config with an error that names keys only", () => {
  const p = credFile(`SHIPROCKET_API_EMAIL=${FAKE_EMAIL}\nSHIPROCKET_API_PASSWORD=${FAKE_PASSWORD}\nEXTRA=prod-secret-xyz\n`);
  assert.throws(
    () => loadLocalConfig({ credentialsPath: p }),
    (err: Error) => {
      assert.match(err.message, /invalid: line 3: key "EXTRA" is not allowed/);
      assertNoValues([err.message]);
      return true;
    },
  );
});

test("credentials: a valid file switches the local config to live READ-ONLY — booking and pickup off", () => {
  const p = credFile(`SHIPROCKET_API_EMAIL=${FAKE_EMAIL}\nSHIPROCKET_API_PASSWORD=${FAKE_PASSWORD}\n`);
  const cfg = loadLocalConfig({ credentialsPath: p });
  assert.equal(cfg.shiprocket, "live-readonly");
  assert.equal(cfg.overrides.SHIPROCKET_MODE, "live");
  assert.equal(cfg.overrides.SHIPROCKET_LIVE_BOOKING_ENABLED, "false");
  assert.equal(cfg.overrides.SHIPROCKET_PICKUP_ENABLED, "false");
  assert.equal(cfg.overrides.SHIPROCKET_API_URL, "https://apiv2.shiprocket.in");
  assert.deepEqual(Object.keys(LIVE_READONLY_SETTINGS).sort(), ["SHIPROCKET_API_URL", "SHIPROCKET_LIVE_BOOKING_ENABLED", "SHIPROCKET_MODE", "SHIPROCKET_NONPROD_LIVE_APPROVED", "SHIPROCKET_PICKUP_ENABLED"]);
  // What the sandbox prints about its config never contains the values.
  assertNoValues(cfg.sources);
  assert.ok(cfg.sources.some((s) => s.includes("values not shown")));
});

// ── the read-only allowlist ──────────────────────────────────────────────────

test("allowlist: only the login and the approved GETs", () => {
  const allowed: [string, string][] = [
    ["POST", "/v1/external/auth/login"],
    ["GET", "/v1/external/settings/company/pickup"],
    ["GET", "/v1/external/courier/serviceability/"],
    ["GET", "/v1/external/courier/track/awb/123456"],
    ["GET", "/v1/external/orders/show/42"],
    ["GET", "/v1/external/orders"],
  ];
  const refused: [string, string][] = [
    ["POST", "/v1/external/orders/create/adhoc"],
    ["POST", "/v1/external/courier/assign/awb"],
    ["POST", "/v1/external/courier/generate/pickup"],
    ["POST", "/v1/external/courier/generate/label"],
    ["POST", "/v1/external/manifests/generate"],
    ["POST", "/v1/external/manifests/print"],
    ["POST", "/v1/external/orders/cancel"],
    ["POST", "/v1/external/orders/cancel/shipment/awbs"],
    ["PATCH", "/v1/external/settings/company/pickup"],
    ["POST", "/v1/external/settings/company/addpickup"],
    ["GET", "/v1/external/courier/generate/pickup"],
    ["GET", "/v1/external/settings/company/pickupx"],
    ["GET", "/v1/external/orders/export"],
    ["GET", "/v1/external/auth/login"],
    ["DELETE", "/v1/external/orders"],
  ];
  for (const [m, p] of allowed) assert.equal(isAllowedShiprocketRequest(m, p), true, `${m} ${p} should be allowed`);
  for (const [m, p] of refused) assert.equal(isAllowedShiprocketRequest(m, p), false, `${m} ${p} should be refused`);
});

// ── the live transport's write block ─────────────────────────────────────────

const HOST = "shiprocket-api.test";
const live = __liveTransportForTests();
beforeEach(() => {
  resetNet();
  __resetShiprocketTokenForTests();
  stubHost(HOST, (req) => (req.url.pathname.endsWith("/auth/login") ? json({ token: "t" }) : json({ ok: true })));
});

test("write block: with booking disabled, every non-GET is refused before anything is sent", async () => {
  assert.equal(env.SHIPROCKET_MODE, "live");
  assert.equal(env.shiprocketLiveBookingAllowed, false);
  for (const p of ["/v1/external/orders/create/adhoc", "/v1/external/courier/assign/awb", "/v1/external/courier/generate/pickup", "/v1/external/orders/cancel"]) {
    await assert.rejects(live({ method: "POST", path: p, body: {} }), ShiprocketWriteBlockedError);
  }
  await assert.rejects(live({ method: "PATCH", path: "/v1/external/orders/1", body: {} }), ShiprocketWriteBlockedError);
  assert.equal(outbound.length, 0, "not even a login was sent");

  // Through the provider's call wrapper: a permanent BOOKING_DISABLED error.
  const r = await call({ method: "POST", path: "/v1/external/orders/create/adhoc", body: {} });
  assert.ok(isError(r));
  if (isError(r)) {
    assert.equal(r.error.code, "BOOKING_DISABLED");
    assert.equal(r.error.classification, "permanent");
  }
  assert.equal(outbound.length, 0);
});

test("write block: GETs (and the login they need) still go through", async () => {
  const res = await live({ method: "GET", path: "/v1/external/settings/company/pickup" });
  assert.equal(res.status, 200);
  assert.deepEqual(outbound.map((r) => `${r.method} ${r.url.pathname}`), ["POST /v1/external/auth/login", "GET /v1/external/settings/company/pickup"]);
});

// ── the pass-through guard (refusal path only — nothing real is reached) ─────

test("pass-through guard: a refused request returns 403 locally, and its record is redacted", async () => {
  const host = "readonly-guard.test";
  allowPassThrough(host, (req) => (isAllowedShiprocketRequest(req.method, req.url.pathname) ? null : json({ message: "Blocked by the local read-only guard" }, 403)));
  const res = await fetch(`https://${host}/v1/external/orders/create/adhoc?x=1`, {
    method: "POST",
    headers: { Authorization: "Bearer real-looking-token" },
    body: JSON.stringify({ password: FAKE_PASSWORD }),
  });
  assert.equal(res.status, 403);
  const rec = outbound.find((r) => r.url.host === host)!;
  assert.equal(rec.body, "[redacted]");
  assert.equal(rec.headers.get("authorization"), null);
  assert.equal(rec.url.search, "");
  assert.equal(blocked.length, 0);
});
