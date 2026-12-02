import crypto from "node:crypto";
import type { Request, Response } from "express";
import { env } from "../config/env.js";
import { supabaseAdmin } from "../lib/supabase.js";
import { safeEqual } from "../lib/safeEqual.js";

/**
 * WhatsApp Cloud API delivery statuses (Meta app → Webhooks → "messages").
 *
 * Why this exists: Meta's send API answering 200 with a message id only means
 * the request was ACCEPTED. Whether the OTP reached the phone is reported later,
 * here: sent → delivered → read, or failed with Meta's error code (131026
 * undeliverable, 131042 payment problem, 131030 recipient not allowed …).
 * Without this endpoint a failed OTP was indistinguishable from a delivered one.
 *
 *   GET  /api/webhooks/whatsapp  — Meta's subscription challenge (verify token)
 *   POST /api/webhooks/whatsapp  — status updates, HMAC-signed with the app secret
 */

/** GET: echoes hub.challenge when hub.verify_token matches. */
export function whatsappWebhookVerify(req: Request, res: Response) {
  const mode = String(req.query["hub.mode"] ?? "");
  const token = String(req.query["hub.verify_token"] ?? "");
  const challenge = String(req.query["hub.challenge"] ?? "");
  if (mode === "subscribe" && env.WHATSAPP_WEBHOOK_VERIFY_TOKEN && safeEqual(token, env.WHATSAPP_WEBHOOK_VERIFY_TOKEN)) {
    res.status(200).type("text/plain").send(challenge);
    return;
  }
  res.status(403).json({ ok: false, error: "Verification failed." });
}

/** X-Hub-Signature-256: "sha256=" + HMAC-SHA256(app secret, raw body). */
export function validWhatsappSignature(rawBody: Buffer | undefined, header: string | undefined): boolean {
  if (!env.WHATSAPP_APP_SECRET || !rawBody || !header?.startsWith("sha256=")) return false;
  const expected = "sha256=" + crypto.createHmac("sha256", env.WHATSAPP_APP_SECRET).update(rawBody).digest("hex");
  return safeEqual(header, expected);
}

interface MetaStatus {
  id?: string;
  status?: string;
  timestamp?: string;
  recipient_id?: string;
  errors?: Array<{ code?: number; title?: string; message?: string; error_data?: { details?: string } }>;
}

/** Status rank: a late "sent" must never overwrite "delivered" or "failed". */
const RANK: Record<string, number> = { accepted: 0, sent: 1, delivered: 2, read: 3, failed: 4 };

/** POST: records each status. Always 200 once authenticated (Meta retries otherwise). */
export async function whatsappWebhookReceive(req: Request, res: Response) {
  if (!validWhatsappSignature(req.rawBody, req.get("x-hub-signature-256"))) {
    res.status(401).json({ ok: false, error: "Invalid signature." });
    return;
  }
  const body = req.body as { entry?: Array<{ changes?: Array<{ field?: string; value?: { statuses?: MetaStatus[] } }> }> };
  const statuses = (body.entry ?? []).flatMap((e) => e.changes ?? []).flatMap((c) => c.value?.statuses ?? []);

  for (const s of statuses) {
    if (!s.id || !s.status) continue;
    const err = s.errors?.[0];
    const next = {
      wamid: s.id,
      status: s.status,
      // Last 4 digits only.
      recipient: s.recipient_id ? `…${s.recipient_id.slice(-4)}` : null,
      error_code: err?.code ?? null,
      error_title: (err?.title ?? err?.message ?? null)?.slice(0, 300) ?? null,
      error_detail: err?.error_data?.details?.slice(0, 500) ?? null,
      updated_at: new Date().toISOString(),
    };
    const { data: prev } = await supabaseAdmin.from("whatsapp_message_status").select("status").eq("wamid", s.id).maybeSingle();
    if (prev && (RANK[String(prev.status)] ?? 0) > (RANK[s.status] ?? 0)) continue;
    const { error } = await supabaseAdmin.from("whatsapp_message_status").upsert(next, { onConflict: "wamid" });
    if (error) console.warn("WhatsApp status not stored (run whatsapp-delivery.sql):", error.message);
    if (s.status === "failed") {
      // The reason an OTP never arrived — in the log, with no number and no code.
      console.error(`WhatsApp message ${s.id} FAILED to ${next.recipient}: [${next.error_code}] ${next.error_title}${next.error_detail ? ` — ${next.error_detail}` : ""}`);
    }
  }
  res.status(200).json({ ok: true });
}

/** GET /api/admin/whatsapp/deliveries?kind=otp — recent sends and their delivery status. */
export async function whatsappDeliveries(req: Request, res: Response) {
  const kind = req.query.kind === "notification" ? "notification" : req.query.kind === "otp" ? "otp" : null;
  let q = supabaseAdmin.from("whatsapp_message_status").select("*").order("updated_at", { ascending: false }).limit(100);
  if (kind) q = q.eq("kind", kind);
  const { data, error } = await q;
  if (error) {
    res.status(200).json({ ok: false, error: "Delivery log unavailable — run supabase/whatsapp-delivery.sql.", data: [] });
    return;
  }
  const rows = data ?? [];
  res.json({
    ok: true,
    summary: {
      total: rows.length,
      delivered: rows.filter((r) => r.status === "delivered" || r.status === "read").length,
      failed: rows.filter((r) => r.status === "failed").length,
      awaitingReport: rows.filter((r) => r.status === "accepted" || r.status === "sent").length,
    },
    data: rows,
  });
}
