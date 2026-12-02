import "./helpers/env-whatsapp-otp.js";
import crypto from "node:crypto";
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { stubHost, json, outbound, resetNet } from "./helpers/net.js";
import { newWorld, startServer, api, CUSTOMER, type World } from "./helpers/world.js";
import { whatsappRecipient } from "../src/lib/whatsapp.js";
import { verifyCustomerSession } from "../src/lib/customerSession.js";
import { checkOtpTemplate } from "../src/controllers/whatsappHealth.controller.js";

/**
 * WhatsApp OTP, end to end through the real code, with Meta's Graph API
 * stubbed. The OTP value is read only from the stubbed request (as the phone
 * would receive it) — never logged.
 */

const GRAPH = "graph.facebook.com";
let mode: "ok" | "template_missing" = "ok";
let sent: Record<string, any>[] = [];
let w: World;
let server: Awaited<ReturnType<typeof startServer>>;

before(async () => {
  stubHost(GRAPH, (req) => {
    const body = JSON.parse(req.body || "{}");
    sent.push({ path: req.url.pathname, auth: req.headers.get("authorization"), body });
    if (mode === "template_missing") {
      return json({ error: { message: "(#132001) Template name does not exist in the translation", code: 132001, error_data: { details: "template name (conroy_login_otp) does not exist in en" } } }, 404);
    }
    return json({ messaging_product: "whatsapp", contacts: [{ input: body.to, wa_id: String(body.to).replace("+", "") }], messages: [{ id: `wamid.TEST${sent.length}` }] });
  });
  server = await startServer();
});
after(async () => server.close());
beforeEach(() => {
  w = newWorld();
  mode = "ok";
  sent = [];
  resetNet();
});

const codeFrom = (req: Record<string, any>) => req.body.template.components[0].parameters[0].text as string;

test("ROOT-CAUSE FIX: the recipient goes to Meta WITH '+' and the country code", () => {
  assert.equal(whatsappRecipient("+919876543210"), "+919876543210");
  assert.equal(whatsappRecipient("+91 98765-43210"), "+919876543210");
  // Without '+', Meta prepends CONROY's own country code (+91) → wrong number. Refused instead.
  assert.throws(() => whatsappRecipient("919876543210"), /country code/);
  assert.throws(() => whatsappRecipient("9876543210"), /country code/);
});

test("send: the approved authentication template, code in body AND copy-code button, to '+91…'", async () => {
  const res = await api(server.url, "POST", "/auth/phone/start", { body: { phone: "98765 43210", mode: "signin" } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.channel, "whatsapp");
  assert.equal(res.body.mock, false);
  assert.equal(res.body.code, undefined, "the code is never returned to the browser");
  assert.equal(sent.length, 1);
  const r = sent[0];
  assert.equal(r.path, "/v21.0/100200300/messages");
  assert.equal(r.auth, "Bearer test-wa-token");
  assert.equal(r.body.to, "+919876543210");
  assert.equal(r.body.template.name, "conroy_login_otp");
  assert.equal(r.body.template.language.code, "en");
  const [bodyC, buttonC] = r.body.template.components;
  assert.equal(bodyC.type, "body");
  assert.deepEqual(buttonC, { type: "button", sub_type: "url", index: "0", parameters: [{ type: "text", text: codeFrom(r) }] });
  assert.match(codeFrom(r), /^\d{6}$/);
  // The send is recorded for the delivery webhook: masked number, never the code.
  const log = w.db.rows("whatsapp_message_status")[0];
  assert.equal(log.wamid, "wamid.TEST1");
  assert.equal(log.kind, "otp");
  assert.equal(log.recipient, "…3210");
  assert.equal(log.status, "accepted");
  assert.ok(!JSON.stringify(log).includes(codeFrom(r)));
});

test("verify: the right code signs in (signed session); wrong code → 401; code is single-use", async () => {
  await api(server.url, "POST", "/auth/phone/start", { body: { phone: CUSTOMER, mode: "signin" } });
  const code = codeFrom(sent[0]);
  const wrong = await api(server.url, "POST", "/auth/phone/verify", { body: { phone: CUSTOMER, code: code === "111111" ? "222222" : "111111", mode: "signin" } });
  assert.equal(wrong.status, 401);
  const ok = await api(server.url, "POST", "/auth/phone/verify", { body: { phone: CUSTOMER, code, mode: "signin" } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const claims = verifyCustomerSession(ok.body.data.session.access_token);
  assert.equal(claims?.phone, CUSTOMER);
  const reuse = await api(server.url, "POST", "/auth/phone/verify", { body: { phone: CUSTOMER, code, mode: "signin" } });
  assert.equal(reuse.status, 401, "consumed on success");
});

test("expiry: a code lives OTP_TTL_MINUTES (5), not 1 minute; an expired code is refused", async () => {
  await api(server.url, "POST", "/auth/phone/start", { body: { phone: CUSTOMER, mode: "signin" } });
  const row = w.db.table("otp_codes")[0];
  const ttlMin = (new Date(String(row.expires_at)).getTime() - Date.now()) / 60_000;
  assert.ok(ttlMin > 4.9 && ttlMin <= 5, `ttl ${ttlMin}`);
  row.expires_at = new Date(Date.now() - 1000).toISOString();
  const res = await api(server.url, "POST", "/auth/phone/verify", { body: { phone: CUSTOMER, code: codeFrom(sent[0]), mode: "signin" } });
  assert.equal(res.status, 401);
  assert.match(res.body.error, /expired/);
});

test("resend replaces the previous code (only the newest works)", async () => {
  await api(server.url, "POST", "/auth/phone/start", { body: { phone: CUSTOMER, mode: "signin" } });
  await api(server.url, "POST", "/auth/phone/start", { body: { phone: CUSTOMER, mode: "signin" } });
  const [first, second] = sent.map(codeFrom);
  if (first !== second) {
    const old = await api(server.url, "POST", "/auth/phone/verify", { body: { phone: CUSTOMER, code: first, mode: "signin" } });
    assert.equal(old.status, 401);
  }
  const fresh = await api(server.url, "POST", "/auth/phone/verify", { body: { phone: CUSTOMER, code: second, mode: "signin" } });
  assert.equal(fresh.status, 200);
});

test("provider failure (Meta 132001 — template/language) is surfaced, and no code is stored", async () => {
  mode = "template_missing";
  const res = await api(server.url, "POST", "/auth/phone/start", { body: { phone: CUSTOMER, mode: "signin" } });
  assert.equal(res.status, 502);
  assert.match(res.body.error, /132001/);
  assert.equal(w.db.rows("otp_codes").length, 0, "a code nobody received can't be left behind");
});

test("unknown number on sign-in → 404 before anything is sent", async () => {
  const res = await api(server.url, "POST", "/auth/phone/start", { body: { phone: "+919111111111", mode: "signin" } });
  assert.equal(res.status, 404);
  assert.equal(sent.length, 0);
});

// ── delivery-status webhook ─────────────────────────────────────────────────

const sign = (raw: string) => "sha256=" + crypto.createHmac("sha256", "test-app-secret").update(raw).digest("hex");
const statusEvent = (wamid: string, status: string, errors?: unknown[]) =>
  JSON.stringify({ object: "whatsapp_business_account", entry: [{ changes: [{ field: "messages", value: { statuses: [{ id: wamid, status, recipient_id: "919876543210", timestamp: "1", ...(errors ? { errors } : {}) }] } }] }] });

test("webhook: Meta's subscription challenge needs the verify token", async () => {
  const ok = await fetch(`${server.url}/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=test-verify-token&hub.challenge=12345`);
  assert.equal(ok.status, 200);
  assert.equal(await ok.text(), "12345");
  const bad = await fetch(`${server.url}/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=1`);
  assert.equal(bad.status, 403);
});

test("webhook: a failed delivery is recorded with Meta's error; unsigned posts are refused; late 'sent' never overwrites", async () => {
  await api(server.url, "POST", "/auth/phone/start", { body: { phone: CUSTOMER, mode: "signin" } });
  const raw = statusEvent("wamid.TEST1", "failed", [{ code: 131026, title: "Message undeliverable" }]);
  const unsigned = await api(server.url, "POST", "/webhooks/whatsapp", { raw });
  assert.equal(unsigned.status, 401);
  const signed = await api(server.url, "POST", "/webhooks/whatsapp", { raw, headers: { "x-hub-signature-256": sign(raw) } });
  assert.equal(signed.status, 200);
  const late = statusEvent("wamid.TEST1", "sent");
  await api(server.url, "POST", "/webhooks/whatsapp", { raw: late, headers: { "x-hub-signature-256": sign(late) } });
  const row = w.db.rows("whatsapp_message_status")[0];
  assert.equal(row.status, "failed");
  assert.equal(row.error_code, 131026);
  assert.equal(row.recipient, "…3210");
  const report = await api(server.url, "GET", "/admin/whatsapp/deliveries?kind=otp", { headers: { "x-admin-key": "test-admin-key" } });
  assert.equal(report.body.summary.failed, 1);
});

test("template check: name, language, approval, AUTHENTICATION category and copy-code button are all verified", () => {
  const good = checkOtpTemplate([
    { name: "conroy_login_otp", language: "en", status: "APPROVED", category: "AUTHENTICATION", components: [{ type: "BODY", text: "{{1}} is your code." }, { type: "BUTTONS", buttons: [{ type: "OTP", otp_type: "COPY_CODE" }] }] },
  ]);
  assert.equal(good.ok, true, good.problems.join(" "));
  const wrongLang = checkOtpTemplate([{ name: "conroy_login_otp", language: "en_US", status: "APPROVED", category: "AUTHENTICATION", components: [] }]);
  assert.equal(wrongLang.ok, false);
  assert.match(wrongLang.problems.join(" "), /not in language "en"/);
  const pending = checkOtpTemplate([{ name: "conroy_login_otp", language: "en", status: "PENDING", category: "UTILITY", components: [] }]);
  assert.match(pending.problems.join(" "), /PENDING/);
  assert.match(pending.problems.join(" "), /AUTHENTICATION/);
  assert.match(pending.problems.join(" "), /no OTP button/);
  assert.equal(checkOtpTemplate([]).ok, false);
});

test("nothing but Meta's Graph API was contacted", () => {
  assert.ok(outbound.every((r) => r.url.host === GRAPH || r.url.hostname === "127.0.0.1"));
});
