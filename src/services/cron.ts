import { runDueShipmentJobs } from "./shipping/jobs.js";
import { pollActiveShipments } from "./shipping/poll.js";
import { reconcilePendingPayments } from "./payments/razorpayPayments.js";

export interface CronStep<T> {
  ok: boolean;
  result?: T;
  error?: string;
}

async function isolated<T>(name: string, run: () => Promise<T>): Promise<CronStep<T>> {
  try {
    return { ok: true, result: await run() };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`Cron step "${name}" failed (other steps still ran):`, message);
    return { ok: false, error: message };
  }
}

/**
 * One maintenance pass — the daily cron and the admin "drain" button.
 *
 * Order matters: existing shipment jobs (today's Delhivery behaviour) run
 * FIRST, so nothing added later — payment reconciliation, Shiprocket polling
 * — can delay or prevent them. Each step is isolated: a failure in one is
 * reported, never thrown, and the remaining steps still run. Reconciliation
 * then gets its own time budget; a payment it confirms queues its shipment,
 * which the next pass (or the immediate attempt inside confirmation) books.
 */
export async function runMaintenancePass() {
  const shipments = await isolated("shipment jobs", () => runDueShipmentJobs());
  const payments = await isolated("payment reconciliation", () => reconcilePendingPayments(40, 20_000));
  const polled = await isolated("shiprocket poll", () => pollActiveShipments());
  return { shipments, payments, polled, processed: shipments.result?.processed ?? 0 };
}
