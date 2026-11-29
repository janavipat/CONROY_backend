import crypto from "node:crypto";
import type { Request, Response } from "express";
import { env } from "../config/env.js";
import { supabaseAdmin } from "../lib/supabase.js";
import { confirmShiprocketStatus, parseShiprocketWebhook } from "../lib/shipping/providers/shiprocket/index.js";
import { SHIPROCKET_TERMINAL_STATUSES } from "../lib/shipping/providers/shiprocket/status-map.js";
import { applyScan } from "../services/shipping/applyScan.js";

/** Constant-time string comparison (length leak only). */
function sameSecret(given: string | undefined, expected: string): boolean {
  if (!given || !expected) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Best-effort forensic log; the table is optional (shipping-v2.sql). */
async function logCourierWebhook(provider: string, authenticated: boolean, matched: boolean | null, payload: unknown, note?: string) {
  try {
    await supabaseAdmin.from("courier_webhook_log").insert({ provider, authenticated, matched, note: note ?? null, payload: payload ?? {} });
  } catch {
    /* never let logging affect the webhook */
  }
}

/**
 * POST /api/webhooks/courier/ship-events — Shiprocket tracking webhook.
 *
 * Auth: Shiprocket sends the configured security token as the x-api-key
 * header (official docs). No signature/HMAC is documented, so as defense in
 * depth any status that ends a shipment or moves money (Delivered, RTO
 * Delivered, Cancelled) is re-confirmed against Shiprocket's tracking API
 * before it's applied. Shiprocket expects a 200 for anything it should not
 * retry; duplicates are absorbed by the shipment_events de-duplication.
 */
export async function courierEventsWebhook(req: Request, res: Response) {
  if (!env.SHIPROCKET_WEBHOOK_TOKEN || !sameSecret(req.header("x-api-key"), env.SHIPROCKET_WEBHOOK_TOKEN)) {
    // Don't store an unauthenticated caller's body: anyone could fill the table.
    await logCourierWebhook("shiprocket", false, null, { bytes: req.rawBody?.length ?? 0 }, "rejected: bad or missing x-api-key");
    res.status(401).json({ ok: false });
    return;
  }

  const event = parseShiprocketWebhook(req.body);
  if (!event) {
    await logCourierWebhook("shiprocket", true, null, req.body, "unrecognized payload");
    res.status(200).json({ ok: true, note: "unrecognized payload shape, logged for review" });
    return;
  }

  if (SHIPROCKET_TERMINAL_STATUSES.has(event.internalStatus)) {
    const confirmed = await confirmShiprocketStatus(event.waybill, event.statusCode ?? "");
    if (confirmed !== true) {
      const current = confirmed === null ? "unavailable" : "a different status";
      // Not confirmed: keep it out of shipment_events entirely. Recording it
      // there would occupy the de-duplication slot and make the genuine event
      // (from a later webhook or the poll) look like a duplicate.
      await logCourierWebhook("shiprocket", true, null, req.body, `terminal status not confirmed by tracking (tracking says ${current})`);
      res.status(200).json({ ok: true, applied: false, note: "pending confirmation" });
      return;
    }
  }

  try {
    const result = await applyScan(event, "shiprocket");
    if (result.unmatched) await logCourierWebhook("shiprocket", true, false, req.body, "no shipment with this AWB");
    res.status(200).json({ ok: true, ...result });
  } catch (err) {
    console.error("Shiprocket webhook: applyScan failed:", err instanceof Error ? err.message : err);
    res.status(200).json({ ok: true, note: "processing error, logged" });
  }
}
