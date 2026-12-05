import "./helpers/env-otp-scenarios.js";
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { stubHost, json } from "./helpers/net.js";
import { FakeSupabase } from "./helpers/fakeSupabase.js";
import { __setSupabaseClientsForTests } from "../src/lib/supabase.js";
import { createApp } from "../src/app.js";

/**
 * Stage 1 OTP scenarios (17), restored into the Stage 2 suite. WhatsApp OTP
 * sign-up and sign-in through the real production code path,
 * with Meta's Graph API stubbed (every other host is blocked by net.ts).
 * The code is read only from the stubbed Meta request, as the phone would
 * receive it.
 */

let meta: "accept" | "reject" = "accept";
let sent: Array<Record<string, any>> = [];
/** Per-test Meta behaviour: return a response, or throw to simulate a network failure. */
let metaOverride: ((attempt: number) => Response) | null = null;
let db: FakeSupabase;
let base = "";
let close: () => void = () => {};
const logs: string[] = [];

before(async () => {
  stubHost("graph.facebook.com", (req) => {
    const body = JSON.parse(req.body || "{}");
    sent.push(body);
    if (metaOverride) return metaOverride(sent.length);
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
  metaOverride = null;
  sent = [];
  // bump_rate_limit as production has it (fixed window per key).
  const windows = new Map<string, number>();
  const rpc = db.rpc.bind(db);
  (db as any).rpc = async (fn: string, args: Record<string, any> = {}) => {
    if (fn !== "bump_rate_limit") return rpc(fn, args);
    const n = (windows.get(args.p_key) ?? 0) + 1;
    windows.set(args.p_key, n);
    return { data: n <= args.p_max, error: null };
  };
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

/* ───────────── Remaining scenarios (Meta mocked; nothing real is reached) ───────────── */

const PHONE = "+919876500001"; // existing customer → sign-in
const signin = () => post("/auth/phone/start", { phone: PHONE, mode: "signin" });
const verifyWith = (code: string) => post("/auth/phone/verify", { phone: PHONE, code, mode: "signin" });
const wrong = (code: string) => String((Number(code) % 900000) + 100001).padStart(6, "1");

test("INVALID OTP: refused, counted; 5 wrong attempts lock the code (even the right one is then refused)", async () => {
  await signin();
  const right = codeOf(sent[0]);
  const bad = wrong(right);
  const first = await verifyWith(bad);
  assert.equal(first.status, 401);
  assert.equal(first.body.error, "Invalid code.");
  assert.equal(db.table("otp_codes")[0].attempts, 1);
  for (let i = 0; i < 4; i++) await verifyWith(bad);
  const locked = await verifyWith(right);
  assert.equal(locked.status, 401);
  assert.match(locked.body.error, /Too many incorrect attempts/);
  assert.equal(db.table("otp_codes").length, 0, "locked code is deleted");
  assert.match(logs.join("\n"), /otp-verify mode=signin to=…0001 result=401 .*Too many incorrect attempts/);
});

test("INVALID OTP: malformed input is rejected before any lookup (422)", async () => {
  await signin();
  const res = await verifyWith("12ab");
  assert.equal(res.status, 422);
  assert.equal(db.table("otp_codes")[0].attempts, 0);
});

test("EXPIRED OTP: just past the window is refused and removed; a code is single-use", async () => {
  await signin();
  const code = codeOf(sent[0]);
  db.table("otp_codes")[0].expires_at = new Date(Date.now() - 1).toISOString();
  const expired = await verifyWith(code);
  assert.equal(expired.status, 401);
  assert.equal(expired.body.error, "The code has expired. Please request a new one.");
  assert.equal(db.table("otp_codes").length, 0);
  // A fresh code, used twice: second use refused.
  await signin();
  const fresh = codeOf(sent[1]);
  assert.equal((await verifyWith(fresh)).status, 200);
  const reuse = await verifyWith(fresh);
  assert.equal(reuse.status, 401);
  assert.match(reuse.body.error, /No code was requested/);
});

test("RESEND: the new code replaces the old one (old refused, new accepted) and the window restarts", async () => {
  await signin();
  const oldCode = codeOf(sent[0]);
  db.table("otp_codes")[0].expires_at = new Date(Date.now() + 10_000).toISOString(); // old one nearly expired
  await signin(); // resend
  assert.equal(sent.length, 2);
  const newCode = codeOf(sent[1]);
  assert.equal(db.table("otp_codes").length, 1, "one code per number");
  const ttl = new Date(String(db.table("otp_codes")[0].expires_at)).getTime() - Date.now();
  assert.ok(ttl > 4.9 * 60_000, "resend gives a full 5 minutes again");
  if (oldCode !== newCode) assert.equal((await verifyWith(oldCode)).status, 401, "old code no longer valid");
  assert.equal((await verifyWith(newCode)).status, 200);
});

test("RESEND LIMIT: 5 sends per number per 10 minutes, the 6th is refused without contacting Meta", async () => {
  for (let i = 0; i < 5; i++) assert.equal((await signin()).status, 200);
  const sixth = await signin();
  assert.equal(sixth.status, 429);
  assert.match(sixth.body.error, /Too many verification codes/);
  assert.equal(sent.length, 5, "Meta not called for the 6th");
});

for (const [label, status, error] of [
  ["template missing (132001)", 404, { message: "(#132001) Template name does not exist in the translation", code: 132001, error_data: { details: "template name (otp_auth) does not exist in en" } }],
  ["token expired (190)", 401, { message: "Error validating access token: Session has expired", code: 190 }],
  ["parameter mismatch (132000)", 400, { message: "(#132000) Number of parameters does not match the expected number of params", code: 132000 }],
  ["rate limited (130429)", 400, { message: "(#130429) Rate limit hit", code: 130429 }],
] as const) {
  test(`META REJECTION — ${label}: customer sees an error (no false "sent"), nothing stored, Meta's code logged`, async () => {
    metaOverride = () => json({ error }, status);
    const res = await signin();
    assert.equal(res.status, 502);
    assert.ok(res.body.error.includes(`[WA ${error.code}]`), res.body.error);
    assert.equal(db.table("otp_codes").length, 0, "no code stored for a message that was never sent");
    assert.match(logs.join("\n"), new RegExp(`meta=rejected http=${status} code=${error.code}`));
    assert.match(logs.join("\n"), /otp-start mode=signin to=…0001 result=502/);
    assert.ok(!logs.join("\n").includes("test-wa-token"));
  });
}

test("NETWORK TIMEOUT: every attempt times out → 503 'Couldn't reach WhatsApp', 3 attempts, nothing stored", async () => {
  metaOverride = () => {
    throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
  };
  const res = await signin();
  assert.equal(res.status, 503);
  assert.match(res.body.error, /Couldn't reach WhatsApp right now/);
  assert.equal(sent.length, 3, "retried 3 times");
  assert.equal(db.table("otp_codes").length, 0);
  const all = logs.join("\n");
  assert.match(all, /WhatsApp send attempt 1\/3 failed: TimeoutError/);
  assert.match(all, /WhatsApp send attempt 3\/3 failed: TimeoutError/);
  assert.match(all, /otp-start mode=signin to=…0001 result=503/);
});

test("NETWORK: a transient reset on the first attempt is retried and the code still arrives", async () => {
  metaOverride = (attempt) => {
    if (attempt === 1) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
    return json({ messaging_product: "whatsapp", messages: [{ id: "wamid.RETRY" }] });
  };
  const res = await signin();
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(sent.length, 2);
  assert.equal(db.table("otp_codes").length, 1);
  assert.match(logs.join("\n"), /attempt 1\/3 failed: ECONNRESET/);
  assert.equal((await verifyWith(codeOf(sent[1]))).status, 200);
});
