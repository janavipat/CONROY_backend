import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

/**
 * The approval gate for the ONE real Shiprocket order the local sandbox may
 * create (`--create-one-order`). It sits on the network guard, in front of
 * the real API, and decides each POST /v1/external/orders/create/adhoc:
 *
 *   - nothing approved yet → the request is HELD: its exact JSON body is saved
 *     to local-data/shiprocket-approval/pending.json for review, and a local
 *     409 comes back. Nothing leaves the machine.
 *   - approved.json holds the SHA-256 of exactly this body → it is sent, once.
 *     sent.json is written BEFORE it goes out, so even a lost reply can never
 *     lead to a second order.
 *   - sent.json exists → every further create is refused (one order, ever,
 *     across restarts — delete the folder only on purpose).
 *
 * The folder is under local-data/ (gitignored).
 */

export interface ApprovalFiles {
  dir: string;
  pending: string;
  approved: string;
  sent: string;
}

export function approvalFiles(dir = fileURLToPath(new URL("../local-data/shiprocket-approval/", import.meta.url))): ApprovalFiles {
  return { dir, pending: path.join(dir, "pending.json"), approved: path.join(dir, "approved.json"), sent: path.join(dir, "sent.json") };
}

export const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

export type CreateDecision =
  | { action: "send"; sha: string }
  | { action: "hold"; sha: string; reason: string }
  | { action: "refuse"; reason: string };

function readJson<T>(file: string): T | null {
  try {
    return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as T) : null;
  } catch {
    return null;
  }
}

/** Decides one create-order request body. Writes pending/sent records as a side effect. */
export function decideCreateOrder(body: string, files: ApprovalFiles = approvalFiles(), now = new Date()): CreateDecision {
  mkdirSync(files.dir, { recursive: true });
  const sent = readJson<{ sha: string; orderId?: string; sentAt: string }>(files.sent);
  if (sent) {
    return { action: "refuse", reason: `One Shiprocket order was already sent (${sent.orderId ?? "?"} at ${sent.sentAt}); no further orders are allowed from the local sandbox.` };
  }

  let payload: Record<string, unknown> | null = null;
  try {
    payload = JSON.parse(body) as Record<string, unknown>;
  } catch {
    return { action: "refuse", reason: "The create-order body is not valid JSON." };
  }
  const sha = sha256(body);
  const orderId = String(payload?.order_id ?? "");

  const approved = readJson<{ sha: string }>(files.approved);
  if (approved?.sha === sha) {
    // Recorded before sending: from here on no second create can pass.
    writeFileSync(files.sent, JSON.stringify({ sha, orderId, sentAt: now.toISOString() }, null, 2));
    return { action: "send", sha };
  }

  // A different payload than the approved one: that approval is void.
  if (approved) rmSync(files.approved, { force: true });
  writeFileSync(files.pending, JSON.stringify({ sha, orderId, heldAt: now.toISOString(), payload }, null, 2));
  return {
    action: "hold",
    sha,
    reason: approved
      ? "Held: this payload differs from the approved one — review local-data/shiprocket-approval/pending.json again."
      : "Held for approval: review local-data/shiprocket-approval/pending.json before it is sent.",
  };
}

/** Approves exactly the payload currently pending (by its hash). */
export function approvePending(expectedSha: string, files: ApprovalFiles = approvalFiles()): { ok: boolean; message: string } {
  const pending = readJson<{ sha: string; orderId: string }>(files.pending);
  if (!pending) return { ok: false, message: "Nothing is pending." };
  if (existsSync(files.sent)) return { ok: false, message: "An order was already sent; nothing more can be approved." };
  if (pending.sha !== expectedSha) return { ok: false, message: "The pending payload changed — it does not match the hash given." };
  writeFileSync(files.approved, JSON.stringify({ sha: pending.sha, orderId: pending.orderId, approvedAt: new Date().toISOString() }, null, 2));
  return { ok: true, message: `Approved payload ${pending.sha.slice(0, 12)}… for order ${pending.orderId}.` };
}

// ── Review helpers (the sandbox's admin preview) ────────────────────────────

export interface PayloadCheck {
  field: string;
  ok: boolean;
  value?: unknown;
  note?: string;
}

const PIN = /^[1-9]\d{5}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Checks a held create-order payload against Shiprocket's required fields and
 * the local test configuration (pickup, temporary box, 500 g per trouser,
 * 100 g box, COD). Every row says what was checked; nothing is fixed up.
 */
export function validatePayload(
  p: Record<string, unknown>,
  expected: { pickupLocation: string; box: { lengthCm: number; breadthCm: number; heightCm: number; boxWeightG: number }; itemWeightG: number },
): PayloadCheck[] {
  const checks: PayloadCheck[] = [];
  const add = (field: string, ok: boolean, note?: string) => checks.push({ field, ok, value: p[field], ...(note ? { note } : {}) });
  const str = (k: string) => typeof p[k] === "string" && (p[k] as string).trim().length > 0;

  add("order_id", str("order_id") && String(p.order_id).length <= 50, "1–50 characters (the CONROY order id)");
  add("order_date", /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(String(p.order_date ?? "")), "YYYY-MM-DD HH:mm (IST)");
  add("pickup_location", p.pickup_location === expected.pickupLocation, `must be "${expected.pickupLocation}"`);
  add("billing_customer_name", str("billing_customer_name"));
  add("billing_address", str("billing_address"));
  add("billing_city", str("billing_city"));
  add("billing_pincode", PIN.test(String(p.billing_pincode ?? "")), "6-digit PIN");
  add("billing_state", str("billing_state"));
  add("billing_country", p.billing_country === "India");
  add("billing_email", EMAIL.test(String(p.billing_email ?? "")), "required by Shiprocket");
  add("billing_phone", /^[6-9]\d{9}$/.test(String(p.billing_phone ?? "")), "10-digit Indian mobile");
  add("shipping_is_billing", typeof p.shipping_is_billing === "boolean");

  const items = Array.isArray(p.order_items) ? (p.order_items as Record<string, unknown>[]) : [];
  checks.push({ field: "order_items", ok: items.length > 0, value: `${items.length} line(s)` });
  let units = 0;
  let lines = 0;
  items.forEach((it, i) => {
    const ok =
      typeof it.name === "string" && it.name.trim() !== "" &&
      typeof it.sku === "string" && it.sku.trim() !== "" &&
      Number.isInteger(it.units) && (it.units as number) > 0 &&
      Number.isInteger(it.selling_price) && (it.selling_price as number) > 0;
    units += Number(it.units) || 0;
    lines += (Number(it.units) || 0) * (Number(it.selling_price) || 0);
    checks.push({ field: `order_items[${i}]`, ok, value: `${it.name} · SKU ${it.sku} · ${it.units} × ₹${it.selling_price}` });
  });

  add("payment_method", p.payment_method === "COD", "COD for this test order");
  const discount = Number(p.total_discount ?? 0);
  add("sub_total", p.sub_total === lines - discount, `items ₹${lines} − discount ₹${discount}`);
  add("shipping_charges", Number.isInteger(p.shipping_charges) && (p.shipping_charges as number) >= 0);
  add("length", p.length === expected.box.lengthCm, `${expected.box.lengthCm} cm (temporary box)`);
  add("breadth", p.breadth === expected.box.breadthCm, `${expected.box.breadthCm} cm (temporary box)`);
  add("height", p.height === expected.box.heightCm, `${expected.box.heightCm} cm (temporary box)`);
  const weightKg = (units * expected.itemWeightG + expected.box.boxWeightG) / 1000;
  add("weight", p.weight === weightKg, `${units} × ${expected.itemWeightG} g + ${expected.box.boxWeightG} g box = ${weightKg} kg`);
  return checks;
}

/** The current state of the approval folder, for the admin preview. */
export function approvalState(files: ApprovalFiles = approvalFiles()) {
  return {
    pending: readJson<{ sha: string; orderId: string; heldAt: string; payload: Record<string, unknown> }>(files.pending),
    approved: readJson<{ sha: string; orderId: string; approvedAt: string }>(files.approved),
    sent: readJson<{ sha: string; orderId: string; sentAt: string }>(files.sent),
  };
}

/**
 * After the approved create was sent: Shiprocket's reply. A definitive
 * VALIDATION rejection (HTTP 400/422, not "already exists") means no order was
 * created — the one-order slot is released and the approval cleared, so a
 * corrected payload can be reviewed and approved again. Anything else
 * (success, "already exists", 5xx, timeout) keeps the slot used: an order may
 * exist, and a second one must never be risked.
 */
export function recordCreateReply(status: number, bodyText: string, files: ApprovalFiles = approvalFiles(), now = new Date()): "kept" | "released" {
  const rejected = (status === 400 || status === 422) && !/already exist/i.test(bodyText);
  const sent = readJson<Record<string, unknown>>(files.sent);
  if (!sent) return "kept";
  if (!rejected) {
    writeFileSync(files.sent, JSON.stringify({ ...sent, replyStatus: status, reply: bodyText.slice(0, 2000) }, null, 2));
    return "kept";
  }
  const record = path.join(files.dir, `rejected-${now.toISOString().replace(/[:.]/g, "-")}.json`);
  writeFileSync(files.sent, JSON.stringify({ ...sent, replyStatus: status, reply: bodyText.slice(0, 2000) }, null, 2));
  renameSync(files.sent, record);
  rmSync(files.approved, { force: true });
  return "released";
}
