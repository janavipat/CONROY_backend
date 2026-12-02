import { supabaseAdmin } from "../../lib/supabase.js";
import { readSettings, writeSettings } from "../../lib/settings.js";
import { ApiError } from "../../middleware/errors.js";

/**
 * Low-stock alerts for the admin dashboard (supabase/stock-alerts.sql).
 *
 *  - stock < threshold (default 10, admin-configurable)  → ONE open alert per
 *    product (a partial unique index makes a duplicate impossible, so a
 *    dashboard refresh or a burst of orders never creates more);
 *  - while open, the alert's stock follows the product's current stock;
 *  - stock back at/above the threshold → the alert is RESOLVED (kept as
 *    history); a later drop opens a NEW alert;
 *  - an admin can ACKNOWLEDGE an alert (it stays listed until resolved, marked
 *    as seen).
 *
 * syncStockAlerts() is idempotent and runs after every stock change (order
 * reservation, cancellation release, admin stock edit) and when the alerts
 * are listed. Best-effort: an alert problem never fails an order.
 */

export const THRESHOLD_KEY = "inventory.lowStockThreshold";
export const DEFAULT_THRESHOLD = 10;

export interface StockAlert {
  id: string;
  product_handle: string;
  product_title: string | null;
  stock: number;
  threshold: number;
  created_at: string;
  updated_at: string;
  acknowledged_at: string | null;
  resolved_at: string | null;
}

function missingTable(error: { code?: string; message?: string } | null): boolean {
  return Boolean(error && (error.code === "PGRST205" || error.code === "42P01" || /stock_alerts/.test(error.message ?? "") && /not find|does not exist/i.test(error.message ?? "")));
}

export async function getLowStockThreshold(): Promise<number> {
  const raw = (await readSettings())[THRESHOLD_KEY];
  const n = Number(raw);
  return raw !== undefined && Number.isInteger(n) && n >= 0 ? n : DEFAULT_THRESHOLD;
}

export async function setLowStockThreshold(threshold: number): Promise<void> {
  if (!Number.isInteger(threshold) || threshold < 0 || threshold > 100000) {
    throw new ApiError(422, "The threshold must be a whole number of units (0 or more).");
  }
  await writeSettings({ [THRESHOLD_KEY]: String(threshold) });
  await syncStockAlerts();
}

/**
 * Brings the alerts in line with current stock. `handles` limits it to the
 * products that just changed; omitted = every product.
 */
export async function syncStockAlerts(handles?: string[]): Promise<{ opened: number; updated: number; resolved: number }> {
  const result = { opened: 0, updated: 0, resolved: 0 };
  try {
    const threshold = await getLowStockThreshold();
    let pq = supabaseAdmin.from("products").select("handle, title, stock");
    if (handles?.length) pq = pq.in("handle", [...new Set(handles)]);
    const { data: products, error: pErr } = await pq;
    if (pErr) throw pErr;

    let aq = supabaseAdmin.from("stock_alerts").select("*").is("resolved_at", null);
    if (handles?.length) aq = aq.in("product_handle", [...new Set(handles)]);
    const { data: open, error: aErr } = await aq;
    if (aErr) {
      if (missingTable(aErr)) return result; // stock-alerts.sql not run yet
      throw aErr;
    }
    const openBy = new Map((open ?? []).map((a) => [a.product_handle as string, a as StockAlert]));
    const now = new Date().toISOString();

    for (const p of products ?? []) {
      const handle = p.handle as string;
      const stock = Number(p.stock ?? 0);
      const alert = openBy.get(handle);
      const low = stock < threshold;
      if (low && !alert) {
        const { error } = await supabaseAdmin
          .from("stock_alerts")
          .insert({ product_handle: handle, product_title: (p.title as string) ?? null, stock, threshold, created_at: now, updated_at: now });
        // 23505: a concurrent sync opened it first — exactly one alert either way.
        if (error && error.code !== "23505") throw error;
        if (!error) result.opened++;
      } else if (low && alert && alert.stock !== stock) {
        await supabaseAdmin.from("stock_alerts").update({ stock, updated_at: now }).eq("id", alert.id).is("resolved_at", null);
        result.updated++;
      } else if (!low && alert) {
        await supabaseAdmin.from("stock_alerts").update({ stock, resolved_at: now, updated_at: now }).eq("id", alert.id).is("resolved_at", null);
        result.resolved++;
      }
    }
  } catch (err) {
    console.warn("Low-stock alert sync skipped:", err instanceof Error ? err.message : (err as { message?: string })?.message ?? err);
  }
  return result;
}

/** Open alerts (newest first) + the threshold, for the dashboard. Syncs first. */
export async function listStockAlerts(): Promise<{ threshold: number; available: boolean; alerts: StockAlert[] }> {
  await syncStockAlerts();
  const threshold = await getLowStockThreshold();
  const { data, error } = await supabaseAdmin
    .from("stock_alerts")
    .select("*")
    .is("resolved_at", null)
    .order("created_at", { ascending: false });
  if (error) {
    if (missingTable(error)) return { threshold, available: false, alerts: [] };
    throw new ApiError(500, error.message);
  }
  return { threshold, available: true, alerts: (data ?? []) as StockAlert[] };
}

export async function acknowledgeStockAlert(id: string): Promise<StockAlert> {
  const { data, error } = await supabaseAdmin
    .from("stock_alerts")
    .update({ acknowledged_at: new Date().toISOString(), updated_at: new Date().toISOString() })
    .eq("id", id)
    .is("acknowledged_at", null)
    .select("*")
    .maybeSingle();
  if (error) throw new ApiError(500, error.message);
  if (!data) {
    const { data: existing } = await supabaseAdmin.from("stock_alerts").select("*").eq("id", id).maybeSingle();
    if (!existing) throw new ApiError(404, "Alert not found.");
    return existing as StockAlert; // already acknowledged — idempotent
  }
  return data as StockAlert;
}
