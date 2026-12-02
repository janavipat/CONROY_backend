import "./helpers/env-whatsapp-missing.js";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { stubHost, json, outbound } from "./helpers/net.js";
import { newWorld, startServer, api, CUSTOMER } from "./helpers/world.js";

/**
 * WhatsApp is the required OTP channel. With it NOT configured (and Twilio
 * SMS available), the backend must fail loudly — never quietly send an SMS.
 */

let server: Awaited<ReturnType<typeof startServer>>;
let smsCalls = 0;
before(async () => {
  newWorld();
  stubHost("api.twilio.com", () => {
    smsCalls++;
    return json({ sid: "SMx" }, 201);
  });
  server = await startServer();
});
after(async () => server.close());

test("WhatsApp not configured → 503, no SMS fallback, nothing stored", async () => {
  const res = await api(server.url, "POST", "/auth/phone/start", { body: { phone: CUSTOMER, mode: "signin" } });
  assert.equal(res.status, 503);
  assert.match(res.body.error, /temporarily unavailable/);
  assert.equal(smsCalls, 0, "no SMS was sent");
  assert.equal(outbound.filter((r) => r.url.host.includes("twilio") || r.url.host.includes("supabase")).length, 0);
});

test("…and verify can't fall through to Supabase SMS either", async () => {
  const res = await api(server.url, "POST", "/auth/phone/verify", { body: { phone: CUSTOMER, code: "123456", mode: "signin" } });
  assert.equal(res.status, 503);
});
