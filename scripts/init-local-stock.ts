/**
 * LOCAL data only (local-data/, gitignored) — never production.
 *
 *   npx tsx scripts/init-local-stock.ts
 *
 * The local equivalent of supabase/inventory-v2.sql's one-time step:
 *  - stock 0 (never set — CONROY products were added with 0 rather than a
 *    guessed figure, and nothing decremented stock before) → 50;
 *  - every stock value > 0 is preserved;
 *  - runs ONCE: recorded in local-data/data-migrations.json, so re-running,
 *    restarting or redeploying never resets stock again.
 * Prints how many products were set and how many already had stock.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const catalogue = new URL("../local-data/products.json", import.meta.url);
const ledger = new URL("../local-data/data-migrations.json", import.meta.url);
const ID = "initial-stock-50";

type Product = { handle: string; title: string; stock?: number | null };
const done = existsSync(ledger) ? (JSON.parse(readFileSync(ledger, "utf8")) as Record<string, unknown>) : {};

if (done[ID]) {
  console.log(`Already applied on ${(done[ID] as { appliedAt: string }).appliedAt} — nothing changed.`);
  console.log(JSON.stringify(done[ID], null, 2));
  process.exit(0);
}

const products = JSON.parse(readFileSync(catalogue, "utf8")) as Product[];
const setTo50: { handle: string; title: string }[] = [];
const kept: { handle: string; title: string; stock: number }[] = [];
for (const p of products) {
  if (!p.stock || p.stock <= 0) {
    p.stock = 50;
    setTo50.push({ handle: p.handle, title: p.title });
  } else {
    kept.push({ handle: p.handle, title: p.title, stock: p.stock });
  }
}
writeFileSync(catalogue, JSON.stringify(products, null, 2));
done[ID] = { appliedAt: new Date().toISOString(), setTo50: setTo50.length, alreadyHadStock: kept.length, set: setTo50, kept };
writeFileSync(ledger, JSON.stringify(done, null, 2));

console.log(`Initial stock: ${setTo50.length} product(s) set to 50; ${kept.length} already had stock (preserved).`);
for (const s of setTo50) console.log(`  → 50  ${s.handle}`);
for (const k of kept) console.log(`  kept ${String(k.stock).padStart(3)}  ${k.handle}`);
