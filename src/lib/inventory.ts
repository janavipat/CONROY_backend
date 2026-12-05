import { env } from "../config/env.js";
import { supabaseAdmin } from "./supabase.js";
import { ApiError } from "../middleware/errors.js";
import { syncStockAlerts } from "../services/inventory/stockAlerts.js";

/** The products of an order — to re-evaluate their low-stock alerts after a stock change. */
async function syncAlertsForOrder(orderId: string): Promise<void> {
  const { data } = await supabaseAdmin.from("order_items").select("product_handle").eq("order_id", orderId);
  const handles = (data ?? []).map((r) => r.product_handle as string);
  if (handles.length) await syncStockAlerts(handles);
}

/**
 * Stock for orders (supabase/inventory-v2.sql).
 *
 *  - availability check  — before an order or a payment is started: a clear
 *    "only N left" instead of a failure later. Advisory (not atomic).
 *  - reserve              — when the order is CONFIRMED (COD saved, prepaid
 *    verified): one database function takes every unit of the order out of
 *    stock all-or-nothing, with a conditional UPDATE per product, so two
 *    customers buying the last unit at the same moment can't both get it.
 *  - release              — when a confirmed order is cancelled: gives the
 *    units back exactly once (a duplicate or concurrent cancel restores
 *    nothing more).
 *
 * Stock is per product (products.stock), not per size.
 *
 * All of this is switched by INVENTORY_ENFORCEMENT (default "off"). Off: the
 * availability check passes and nothing is reserved, so no order is refused
 * or held and no order writes products.stock. Release still runs on cancel,
 * but only gives back units an order actually had reserved — an order placed
 * while enforcement was off has none, so it changes nothing.
 */

/** True when stock is enforced (INVENTORY_ENFORCEMENT=on). */
export function inventoryEnforced(): boolean {
  return env.INVENTORY_ENFORCEMENT === "on";
}

export interface StockShortfall {
  handle: string;
  requested: number;
  available: number;
}

export type ReserveResult =
  | { ok: true; already?: boolean; unmanaged?: boolean }
  | { ok: false; shortfall: StockShortfall[] };

/** inventory-v2.sql not applied yet: the function doesn't exist. */
function missingFunction(error: { code?: string; message?: string } | null): boolean {
  return Boolean(error && (error.code === "PGRST202" || error.code === "42883" || /function .* does not exist|could not find the function/i.test(error.message ?? "")));
}

/**
 * Refuses a cart that asks for more than is in stock (before anything is
 * saved or charged). The reservation at confirmation is what guarantees it.
 */
export async function assertAvailable(lines: { product_handle: string; title: string; quantity: number }[]): Promise<void> {
  if (!inventoryEnforced()) return;
  const wanted = new Map<string, { title: string; qty: number }>();
  for (const l of lines) {
    const w = wanted.get(l.product_handle) ?? { title: l.title, qty: 0 };
    w.qty += l.quantity;
    wanted.set(l.product_handle, w);
  }
  const { data, error } = await supabaseAdmin.from("products").select("handle, stock").in("handle", [...wanted.keys()]);
  if (error) throw new ApiError(500, error.message);
  const stock = new Map((data ?? []).map((p) => [p.handle as string, Number(p.stock ?? 0)]));
  for (const [handle, w] of wanted) {
    const available = stock.get(handle) ?? 0;
    if (available < w.qty) {
      throw new ApiError(
        409,
        available <= 0 ? `${w.title} is out of stock.` : `Only ${available} of ${w.title} left in stock — please reduce the quantity.`,
        { code: "OUT_OF_STOCK", handle, available, requested: w.qty },
      );
    }
  }
}

/** Takes the order's units out of stock, all-or-nothing. Idempotent per order. */
export async function reserveOrderStock(orderId: string): Promise<ReserveResult> {
  // Enforcement off: stock isn't managed — never refuse or hold an order on
  // it, and never touch products.stock.
  if (!inventoryEnforced()) return { ok: true, unmanaged: true };
  const { data, error } = await supabaseAdmin.rpc("reserve_order_stock", { p_order_id: orderId });
  if (error) {
    if (missingFunction(error)) {
      // Before the migration: stock isn't managed yet — never block an order on it.
      console.warn("Stock not reserved (run supabase/inventory-v2.sql):", error.message);
      return { ok: true, unmanaged: true };
    }
    throw new ApiError(500, error.message);
  }
  const r = (data ?? {}) as { ok?: boolean; already?: boolean; shortfall?: StockShortfall[]; error?: string };
  if (r.ok) {
    if (!r.already) await syncAlertsForOrder(orderId);
    return { ok: true, already: r.already };
  }
  return { ok: false, shortfall: r.shortfall ?? [] };
}

/** Gives a cancelled order's units back — exactly once, only if they were reserved. */
export async function releaseOrderStock(orderId: string): Promise<{ released: boolean }> {
  const { data, error } = await supabaseAdmin.rpc("release_order_stock", { p_order_id: orderId });
  if (error) {
    if (missingFunction(error)) {
      console.warn("Stock not released (run supabase/inventory-v2.sql):", error.message);
      return { released: false };
    }
    console.error(`Stock release failed for order ${orderId}:`, error.message);
    return { released: false };
  }
  const released = Boolean((data as { released?: boolean } | null)?.released);
  if (released) await syncAlertsForOrder(orderId);
  return { released };
}

/** Customer-facing text for a shortfall. */
export function shortfallMessage(shortfall: StockShortfall[], titles: Map<string, string>): string {
  const s = shortfall[0];
  if (!s) return "Some items in your order are no longer in stock.";
  const title = titles.get(s.handle) ?? s.handle;
  return s.available <= 0 ? `${title} just went out of stock.` : `Only ${s.available} of ${title} left in stock — please reduce the quantity.`;
}
