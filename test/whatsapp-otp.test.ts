import "./helpers/env.js";
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { stubHost, json } from "./helpers/net.js";
import { FakeSupabase } from "./helpers/fakeSupabase.js";
import { __setSupabaseClientsForTests } from "../src/lib/supabase.js";
import { createApp } from "../src/app.js";

/**
 * WhatsApp OTP sign-up and sign-in through the real production code path,
 * with Meta's Graph API stubbed (every other host is blocked by net.ts).
 * The code is read only from the stubbed Meta request, as the phone would
 * receive it.
 */

let meta: "accept" | "reject" = "accept";
let sent: Array<Record<string, any>> = [];
let db: FakeSupabase;
let base = "";
let close: () => void = () => {};
const logs: string[] = [];

before(async () => {
  stubHost("graph.facebook.com", (req) => {
    const body = JSON.parse(req.body || "{}");
    sent.push(body);
    if (meta === "reject") {
      return json({ error: { message: "(#131030) Recipient phone number not in allowed list", code: 131030, error_data: { details: "Recipient phone number not in allowed list" } } }, 400);
    }
    return json({ messaging_product: "whatsapp", messages: [{ id: `wamid.TEST${sent.length}` }] });
  });
  for (const level of ["log", "warn"] as const) {
    const orig = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
      if (process.env.SHOW_LOGS) orig(...args);
    };
  }
  const server = createApp().listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  close = () => server.close();
});
after(() => close());
beforeEach(() => {
  db = new FakeSupabase();
  __setSupabaseClientsForTests(db);
  db.seed("users", [{ phone: "+919876500001", full_name: "Existing Customer", email: null }]);
  meta = "accept";
  sent = [];
  logs.length = 0;
});

async function post(path: string, body: unknown) {
  const res = await fetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}
const codeOf = (req: Record<string, any>) => req.template.components[0].parameters[0].text as string;

test("sign-up: send → code arrives in the otp_auth template → verify creates the account", async () => {
  const start = await post("/auth/phone/start", { phone: "+919876500002", mode: "signup" });
  assert.equal(start.status, 200, JSON.stringify(start.body));
  assert.equal(start.body.channel, "whatsapp");
  assert.equal(start.body.code, undefined, "the code is never returned to the browser");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].template.name, "otp_auth");
  assert.equal(sent[0].template.language.code, "en");
  assert.equal(sent[0].to, "919876500002", "recipient format unchanged from production (delivered per Meta insights)");
  const code = codeOf(sent[0]);
  assert.equal(sent[0].template.components[1].parameters[0].text, code, "copy-code button carries the same code");

  const verify = await post("/auth/phone/verify", { phone: "+919876500002", code, mode: "signup", fullName: "New Customer" });
  assert.equal(verify.status, 200, JSON.stringify(verify.body));
  assert.ok(db.table("users").some((u) => u.phone === "+919876500002"), "account created");
});

test("sign-in (existing customer) uses the same endpoint and template", async () => {
  const start = await post("/auth/phone/start", { phone: "+919876500001", mode: "signin" });
  assert.equal(start.status, 200, JSON.stringify(start.body));
  const verify = await post("/auth/phone/verify", { phone: "+919876500001", code: codeOf(sent[0]), mode: "signin" });
  assert.equal(verify.status, 200, JSON.stringify(verify.body));
  assert.equal(verify.body.message, "Signed in.");
});

test("FIX: a code is valid for 5 minutes (was 1) — a code entered after 4 minutes still works", async () => {
  await post("/auth/phone/start", { phone: "+919876500001", mode: "signin" });
  const row = db.table("otp_codes")[0];
  const ttl = new Date(String(row.expires_at)).getTime() - Date.now();
  assert.ok(ttl > 4.9 * 60_000 && ttl <= 5 * 60_000, `ttl ${ttl}ms`);
  // Simulate 4 minutes passing: move the expiry 4 minutes closer.
  row.expires_at = new Date(Date.now() + 60_000).toISOString();
  const verify = await post("/auth/phone/verify", { phone: "+919876500001", code: codeOf(sent[0]), mode: "signin" });
  assert.equal(verify.status, 200, JSON.stringify(verify.body));
});

test("an expired code is refused with a clear message", async () => {
  await post("/auth/phone/start", { phone: "+919876500001", mode: "signin" });
  db.table("otp_codes")[0].expires_at = new Date(Date.now() - 1000).toISOString();
  const verify = await post("/auth/phone/verify", { phone: "+919876500001", code: codeOf(sent[0]), mode: "signin" });
  assert.equal(verify.status, 401);
  assert.match(verify.body.error, /expired/);
});

test("FIX: every outcome is logged with Meta's verdict — masked number, never the code", async () => {
  await post("/auth/phone/start", { phone: "+919876500002", mode: "signup" });
  const code = codeOf(sent[0]);
  meta = "reject";
  const rejected = await post("/auth/phone/start", { phone: "+919876500003", mode: "signup" });
  assert.equal(rejected.status, 502);
  assert.match(rejected.body.error, /131030/);
  await post("/auth/phone/start", { phone: "+919876500002", mode: "signin" }); // no account → 404, nothing sent
  await post("/auth/phone/verify", { phone: "+919876500002", code: "111111", mode: "signup", fullName: "X" });

  const all = logs.join("\n");
  assert.match(all, /whatsapp template=otp_auth to=…0002 meta=accepted http=200 id=wamid\.TEST1/);
  assert.match(all, /otp-start mode=signup to=…0002 result=200/);
  assert.match(all, /whatsapp template=otp_auth to=…0003 meta=rejected http=400 code=131030/);
  assert.match(all, /otp-start mode=signup to=…0003 result=502 .*131030/);
  assert.match(all, /otp-start mode=signin to=…0002 result=404 .*No account found/);
  assert.match(all, /otp-verify mode=signup to=…0002 result=401 .*Invalid code/);
  assert.equal(sent.length, 2, "the 404 sent nothing");
  assert.ok(!all.includes(code), "the code never appears in logs");
  // (Excludes the pre-existing limiter warning, which only fires when the
  // bump_rate_limit function is missing — it exists in production.)
  const leaks = logs.filter((l) => l.includes("98765") && !l.startsWith("Rate limit check skipped"));
  assert.deepEqual(leaks, [], "the full number never appears in logs");
  assert.ok(!all.includes("test-wa-token"), "the token never appears in logs");
});

test("registration gate: an existing number on sign-up gets 409 without sending", async () => {
  const res = await post("/auth/phone/start", { phone: "+919876500001", mode: "signup" });
  assert.equal(res.status, 409);
  assert.equal(sent.length, 0);
});
