import "./helpers/env.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";

/**
 * Production must fail safely: each case boots config/env.ts in a child
 * process with a given environment (no network, no server).
 */

function probe(overrides: Record<string, string>) {
  const r = spawnSync(process.execPath, ["--import", "tsx", path.join("test", "helpers", "probe-env.ts"), JSON.stringify(overrides)], {
    encoding: "utf8",
    env: { ...process.env, TEST_ENV_OVERRIDES: "" },
  });
  const line = r.stdout.split(/\r?\n/).find((l) => l.startsWith("PROBE "));
  return { code: r.status, out: line ? JSON.parse(line.slice(6)) : null, stderr: r.stderr };
}

test("production + enforce + missing session secret → refuses to start", () => {
  const r = probe({ NODE_ENV: "production", CUSTOMER_AUTH_MODE: "enforce", CUSTOMER_SESSION_SECRET: "" });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /CUSTOMER_SESSION_SECRET/);
});

test("production + enforce + short session secret → refuses to start", () => {
  const r = probe({ NODE_ENV: "production", CUSTOMER_AUTH_MODE: "enforce", CUSTOMER_SESSION_SECRET: "too-short" });
  assert.equal(r.code, 1);
});

test("production + soft (default) + missing secret → starts, sessions off (safe rollout default)", () => {
  const r = probe({ NODE_ENV: "production", CUSTOMER_AUTH_MODE: "soft", CUSTOMER_SESSION_SECRET: "" });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.out.sessionSecretOk, false);
});

test("OTP test mode is never on in production, whatever OTP_MOCK says", () => {
  const prod = probe({ NODE_ENV: "production", OTP_MOCK: "true", CUSTOMER_AUTH_MODE: "soft" });
  assert.equal(prod.code, 0, prod.stderr);
  assert.equal(prod.out.otpMock, false);
  const dev = probe({ NODE_ENV: "development", OTP_MOCK: "true" });
  assert.equal(dev.out.otpMock, true, "still available for local development");
});

test("demo checkout is refused in production", () => {
  const r = probe({ NODE_ENV: "production", PAYMENTS_ALLOW_DEMO_CHECKOUT: "true", CUSTOMER_AUTH_MODE: "soft" });
  assert.equal(r.code, 1);
});

test("Shiprocket defaults to mock with live booking off; WhatsApp is simulated outside production", () => {
  const r = probe({ SHIPROCKET_MODE: "live", SHIPROCKET_LIVE_BOOKING_ENABLED: "", SHIPROCKET_PICKUP_ENABLED: "" });
  // Blank values aren't valid enum members; the real default is exercised by
  // leaving them unset, below.
  assert.notEqual(r.code, 0);
  const unset = spawnSync(process.execPath, ["--import", "tsx", "-e", `
    process.env.NODE_ENV="test";
    for (const k of ["SHIPROCKET_LIVE_BOOKING_ENABLED","SHIPROCKET_PICKUP_ENABLED","SHIPROCKET_MODE","SHIPROCKET_NONPROD_LIVE_APPROVED","WHATSAPP_DELIVERY"]) delete process.env[k];
    for (const k of ["SUPABASE_URL","SUPABASE_SERVICE_ROLE_KEY","SUPABASE_ANON_KEY","RAZORPAY_KEY_SECRET","WHATSAPP_ACCESS_TOKEN","ADMIN_KEY"]) process.env[k] = "";
    const { env } = await import("./src/config/env.ts");
    console.log("PROBE " + JSON.stringify({ mode: env.SHIPROCKET_MODE, live: env.shiprocketLiveBookingAllowed, approved: env.shiprocketLiveApproved, whatsapp: env.whatsappDelivery }));
  `], { encoding: "utf8" });
  const out = JSON.parse(unset.stdout.split(/\r?\n/).find((l) => l.startsWith("PROBE "))!.slice(6));
  assert.deepEqual(out, { mode: "mock", live: false, approved: false, whatsapp: "simulate" });
});

test("production + SHIPROCKET_MODE=mock → starts, but mock booking is blocked (no fake AWB for a real customer)", () => {
  const ok = probe({ NODE_ENV: "production", CUSTOMER_AUTH_MODE: "soft", SHIPROCKET_MODE: "mock", WHATSAPP_DELIVERY: "live" });
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(ok.out.mockBlocked, true);
  assert.match(ok.stderr, /SHIPROCKET_MODE=mock in production/);
});

test("SHIPPING_PROVIDER_DEFAULT unset/empty → the launch default (Delhivery), Shiprocket dormant and quiet; shiprocket must be chosen explicitly", () => {
  for (const value of ["", "  "]) {
    const r = probe({ SHIPPING_PROVIDER_DEFAULT: value });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.out.provider, "delhivery");
  }
  // Production as launched: nothing set → Delhivery, no Shiprocket alarm.
  const launch = probe({ NODE_ENV: "production", CUSTOMER_AUTH_MODE: "soft", SHIPPING_PROVIDER_DEFAULT: "", SHIPROCKET_MODE: "", WHATSAPP_DELIVERY: "live" });
  assert.equal(launch.code, 0, launch.stderr);
  assert.equal(launch.out.provider, "delhivery");
  assert.doesNotMatch(launch.stderr, /SHIPROCKET_MODE=mock in production/);
  // Production, Shiprocket chosen but left in mock: starts, mock blocked, loud warning.
  const prodMock = probe({ NODE_ENV: "production", CUSTOMER_AUTH_MODE: "soft", SHIPPING_PROVIDER_DEFAULT: "shiprocket", SHIPROCKET_MODE: "mock", WHATSAPP_DELIVERY: "live" });
  assert.equal(prodMock.code, 0, prodMock.stderr);
  assert.equal(prodMock.out.provider, "shiprocket");
  assert.match(prodMock.stderr, /SHIPROCKET_MODE=mock in production/);
  // Production, Delhivery chosen explicitly: Shiprocket dormant, no alarm.
  const dlv = probe({ NODE_ENV: "production", CUSTOMER_AUTH_MODE: "soft", SHIPPING_PROVIDER_DEFAULT: "delhivery", SHIPROCKET_MODE: "mock", WHATSAPP_DELIVERY: "live" });
  assert.equal(dlv.code, 0, dlv.stderr);
  assert.equal(dlv.out.provider, "delhivery");
  assert.doesNotMatch(dlv.stderr, /SHIPROCKET_MODE=mock in production/);
});

test("SHIPROCKET_AUTO_BOOKING: unset → order; accepts order | awb only", () => {
  assert.equal(probe({ SHIPROCKET_AUTO_BOOKING: "" }).out.autoBooking, "order");
  assert.equal(probe({ SHIPROCKET_AUTO_BOOKING: "awb" }).out.autoBooking, "awb");
  const bad = probe({ SHIPROCKET_AUTO_BOOKING: "always" });
  assert.notEqual(bad.code, 0);
  assert.match(bad.stderr, /SHIPROCKET_AUTO_BOOKING/);
});

test("SHIPPING_PROVIDER_DEFAULT accepts only delhivery | shiprocket", () => {
  assert.equal(probe({ SHIPPING_PROVIDER_DEFAULT: "shiprocket" }).out.provider, "shiprocket");
  const bad = probe({ SHIPPING_PROVIDER_DEFAULT: "bluedart" });
  assert.notEqual(bad.code, 0);
  assert.match(bad.stderr, /SHIPPING_PROVIDER_DEFAULT/);
});

test("live outside production is refused unless explicitly approved", () => {
  const refused = probe({ SHIPROCKET_MODE: "live", SHIPROCKET_LIVE_BOOKING_ENABLED: "true" });
  assert.equal(refused.code, 0, refused.stderr);
  assert.equal(refused.out.liveApproved, false);
  assert.equal(refused.out.live, false, "booking can't be enabled without approval");
  const approved = probe({ SHIPROCKET_MODE: "live", SHIPROCKET_NONPROD_LIVE_APPROVED: "true", SHIPROCKET_LIVE_BOOKING_ENABLED: "true" });
  assert.equal(approved.out.liveApproved, true);
  assert.equal(approved.out.live, true);
});

test("Vercel Production approves live Shiprocket even with a non-production NODE_ENV; Preview does not; nothing else changes", () => {
  const base = { NODE_ENV: "development", SHIPROCKET_MODE: "live", SHIPROCKET_LIVE_ORDER_CREATE_ENABLED: "true" };
  const prod = probe({ ...base, VERCEL_ENV: "production" });
  assert.equal(prod.code, 0, prod.stderr);
  assert.equal(prod.out.liveApproved, true);
  assert.equal(prod.out.live, false, "AWB booking still needs SHIPROCKET_LIVE_BOOKING_ENABLED");
  assert.equal(prod.out.whatsapp, "simulate", "WhatsApp default is still keyed off NODE_ENV");
  const preview = probe({ ...base, VERCEL_ENV: "preview" });
  assert.equal(preview.out.liveApproved, false);
});

test("production live needs the booking switch; pickup runs only on opt-in", () => {
  const r = probe({ NODE_ENV: "production", CUSTOMER_AUTH_MODE: "soft", SHIPROCKET_MODE: "live", WHATSAPP_DELIVERY: "live" });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.out.liveApproved, true);
  assert.equal(r.out.live, false);
  assert.equal(r.out.pickup, false);
  assert.equal(r.out.whatsapp, "live");
});
