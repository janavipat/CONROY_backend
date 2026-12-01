import type { Request, Response } from "express";
import { env } from "../config/env.js";
import { ApiError } from "../middleware/errors.js";
import { safeEqual } from "../lib/safeEqual.js";
import { runMaintenancePass } from "../services/cron.js";

/**
 * POST /api/jobs/shipment/run — the daily cron's entrypoint (Vercel Hobby
 * plan caps cron at once/day; see jobs.ts for why that's a safety net here,
 * not the primary path). Also safe to hit manually while testing — it only
 * processes jobs that are actually due, so an extra call is a no-op.
 */
export async function runShipmentJobs(req: Request, res: Response) {
  const auth = req.headers.authorization;
  if (!env.CRON_SECRET || !safeEqual(auth, `Bearer ${env.CRON_SECRET}`)) {
    throw new ApiError(401, "Unauthorized.");
  }
  // Shipment jobs first; reconciliation and polling can't block them.
  res.json({ ok: true, ...(await runMaintenancePass()) });
}
