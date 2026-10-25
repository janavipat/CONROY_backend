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

test("Shiprocket live booking and pickup are off by default", () => {
  const r = probe({ SHIPROCKET_MODE: "live", SHIPROCKET_LIVE_BOOKING_ENABLED: "", SHIPROCKET_PICKUP_ENABLED: "" });
  // Blank values aren't valid enum members; the real default is exercised by
  // leaving them unset, below.
  assert.notEqual(r.code, 0);
  const unset = spawnSync(process.execPath, ["--import", "tsx", "-e", `
    process.env.NODE_ENV="test"; delete process.env.SHIPROCKET_LIVE_BOOKING_ENABLED; delete process.env.SHIPROCKET_PICKUP_ENABLED; delete process.env.SHIPROCKET_MODE;
    for (const k of ["SUPABASE_URL","SUPABASE_SERVICE_ROLE_KEY","SUPABASE_ANON_KEY","RAZORPAY_KEY_SECRET","WHATSAPP_ACCESS_TOKEN","MSG91_AUTH_KEY","ADMIN_KEY"]) process.env[k] = "";
    const { env } = await import("./src/config/env.ts");
    console.log("PROBE " + JSON.stringify({ mode: env.SHIPROCKET_MODE, live: env.shiprocketLiveBookingAllowed, pickup: env.shiprocketPickupEnabled }));
  `], { encoding: "utf8" });
  const out = JSON.parse(unset.stdout.split(/\r?\n/).find((l) => l.startsWith("PROBE "))!.slice(6));
  assert.deepEqual(out, { mode: "off", live: false, pickup: false });
});
