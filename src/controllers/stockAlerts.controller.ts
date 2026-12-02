import type { Request, Response } from "express";
import { z } from "zod";
import { acknowledgeStockAlert, listStockAlerts, setLowStockThreshold } from "../services/inventory/stockAlerts.js";

/** GET /api/admin/stock-alerts — open low-stock alerts (synced first) + the threshold. */
export async function getStockAlerts(_req: Request, res: Response) {
  res.json({ ok: true, data: await listStockAlerts() });
}

/** POST /api/admin/stock-alerts/:id/acknowledge — idempotent. */
export async function ackStockAlert(req: Request, res: Response) {
  res.json({ ok: true, data: await acknowledgeStockAlert(req.params.id) });
}

const thresholdSchema = z.object({ threshold: z.coerce.number().int().min(0).max(100000) });

/** PUT /api/admin/stock-alerts/threshold { threshold } — saves it and re-evaluates every product. */
export async function putStockAlertThreshold(req: Request, res: Response) {
  const { threshold } = thresholdSchema.parse(req.body ?? {});
  await setLowStockThreshold(threshold);
  res.json({ ok: true, data: await listStockAlerts() });
}
