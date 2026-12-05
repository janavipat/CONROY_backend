// Usage (throwaway in-process PostgreSQL 16, no network, no Supabase):
//   npm i --no-save @electric-sql/pglite@0.2.17 && node scripts/check-migrations.mjs
// Runs CONROY's SQL migrations against a real PostgreSQL 16 (PGlite, in-process,
// no network, throwaway database) to check correctness, repeatability and the
// effect on existing (legacy) rows. Never touches Supabase or production.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";

const REPO = fileURLToPath(new URL("../supabase", import.meta.url));
const db = new PGlite();
const results = [];
const ok = (name, detail = "") => results.push(["PASS", name, detail]);
const bad = (name, detail = "") => results.push(["FAIL", name, detail]);

async function expectError(name, sql, params, code) {
  try {
    await db.query(sql, params);
    bad(name, "no error raised");
  } catch (e) {
    (code ? e.code === code : true) ? ok(name, `${e.code} ${e.message.slice(0, 80)}`) : bad(name, `${e.code} ${e.message}`);
  }
}

// Minimal Supabase environment the base files reference.
await db.exec(`
  do $$ begin
    if not exists (select from pg_roles where rolname = 'anon') then create role anon; end if;
    if not exists (select from pg_roles where rolname = 'authenticated') then create role authenticated; end if;
    if not exists (select from pg_roles where rolname = 'service_role') then create role service_role; end if;
  end $$;
  create schema if not exists auth;
  create or replace function auth.uid() returns uuid language sql as 'select null::uuid';
  create or replace function auth.role() returns text language sql as 'select null::text';
`);

// 1. Production-like base schema from the repo's own files (the ones the
//    shipping/payment code depends on), in dependency order.
const BASE = ["schema.sql", "users.sql", "payments.sql", "offers.sql", "inventory.sql", "cancel-order.sql", "shipping.sql", "soft-delete-orders.sql", "whatsapp-notifications.sql"];
for (const f of BASE) {
  try {
    // PGlite has no pgcrypto extension; gen_random_uuid() is core in PG13+.
    const sql = fs.readFileSync(path.join(REPO, f), "utf8").replace(/create extension if not exists "?pgcrypto"?;/gi, "-- (pgcrypto: built in)");
    await db.exec(sql);
    ok(`base: ${f}`);
  } catch (e) {
    bad(`base: ${f}`, e.message.slice(0, 160));
  }
}

// 2. Legacy data, as production has it before the new migrations.
await db.exec(`
  insert into public.products (id, handle, title, color, fit, price, currency, sizes) values ('linen-ivory', 'linen-ivory', 'Ivory', 'Ivory', 'Straight', 1999, 'INR', '{32}') on conflict do nothing;
  insert into public.orders (id, email, phone, subtotal, status, fulfillment_status)
    values ('11111111-1111-1111-1111-111111111111', '', '+919876543210', 1999, 'cod_pending', 'Manifested'),
           ('22222222-2222-2222-2222-222222222222', '', '+919876543210', 1999, 'cancelled', 'Cancelled');
  insert into public.order_items (order_id, product_handle, title, size, fit, price, quantity)
    values ('11111111-1111-1111-1111-111111111111', 'linen-ivory', 'Ivory', '32', 'Straight', 1999, 1);
  insert into public.shipments (order_id, ref_no, waybill, status, create_response)
    values ('11111111-1111-1111-1111-111111111111', '11111111-1111-1111-1111-111111111111', 'DLV000001', 'Success', '{"success":true}');
  insert into public.shipment_events (shipment_id, waybill, status, occurred_at, payload)
    select id, 'DLV000001', 'Manifested', '2026-10-20T10:00:00Z', '{}' from public.shipments;
`).then(() => ok("legacy rows inserted"), (e) => bad("legacy rows inserted", e.message));

// 3. Pre-check queries from payments-hardening.sql (must return 0 rows).
const dupPay = await db.query(`select razorpay_payment_id, count(*) from public.orders where razorpay_payment_id is not null group by 1 having count(*) > 1`);
const dupOrd = await db.query(`select razorpay_order_id, count(*) from public.orders where razorpay_order_id is not null group by 1 having count(*) > 1`);
dupPay.rows.length === 0 && dupOrd.rows.length === 0 ? ok("pre-check queries run, 0 duplicates") : bad("pre-check queries");

// 4. The new migrations — twice each (repeatability).
for (const run of [1, 2]) {
  for (const f of ["payments-hardening.sql", "shipping-v2.sql", "shipping-v3.sql", "shipping-v4.sql"]) {
    try {
      await db.exec(fs.readFileSync(path.join(REPO, f), "utf8"));
      ok(`migration ${f} (run ${run})`);
    } catch (e) {
      bad(`migration ${f} (run ${run})`, e.message.slice(0, 200));
    }
  }
}

// 5. Effect on existing rows.
const ev = await db.query(`select provider, status_code from public.shipment_events`);
ev.rows.every((r) => r.provider === "delhivery" && r.status_code === null) ? ok("existing events backfilled provider='delhivery'") : bad("existing events provider", JSON.stringify(ev.rows));
const sh = await db.query(`select provider, waybill, stage, last_error from public.shipments`);
sh.rows[0]?.provider === "delhivery" && sh.rows[0]?.waybill === "DLV000001" && sh.rows[0]?.stage === null ? ok("existing shipment untouched (new columns null)") : bad("existing shipment", JSON.stringify(sh.rows));
const cnt = await db.query(`select (select count(*) from public.orders)::int o, (select count(*) from public.order_items)::int i, (select count(*) from public.shipments)::int s`);
JSON.stringify(cnt.rows[0]) === JSON.stringify({ o: 2, i: 1, s: 1 }) ? ok("no rows added/removed by migrations") : bad("row counts", JSON.stringify(cnt.rows[0]));

// 6. Constraints and indexes behave as intended.
await db.query(`update public.orders set razorpay_payment_id = 'pay_1', razorpay_order_id = 'order_1' where id = '11111111-1111-1111-1111-111111111111'`);
await expectError("unique razorpay_payment_id", `update public.orders set razorpay_payment_id = 'pay_1' where id = '22222222-2222-2222-2222-222222222222'`, [], "23505");
await expectError("unique razorpay_order_id", `update public.orders set razorpay_order_id = 'order_1' where id = '22222222-2222-2222-2222-222222222222'`, [], "23505");
await expectError("orders_status_chk rejects unknown status on insert", `insert into public.orders (email, subtotal, status) values ('', 1, 'bogus')`, [], "23514");
await db.query(`insert into public.orders (email, subtotal, status) values ('', 1, 'paid')`).then(() => ok("orders_status_chk allows 'paid'"), (e) => bad("status paid", e.message));

await db.query(`insert into public.payment_intents (razorpay_order_id, amount_paise, cart, subtotal) values ('order_A', 139900, '{}', 1999)`);
await expectError("payment_intents unique razorpay_order_id", `insert into public.payment_intents (razorpay_order_id, amount_paise, cart, subtotal) values ('order_A', 1, '{}', 1)`, [], "23505");
await expectError("payment_intents status check", `update public.payment_intents set status = 'weird'`, [], "23514");
await db.query(`update public.payment_intents set status = 'needs_review'`).then(() => ok("payment_intents allows needs_review"), (e) => bad("needs_review", e.message));
await expectError("payment_intents amount > 0", `insert into public.payment_intents (razorpay_order_id, amount_paise, cart, subtotal) values ('order_B', 0, '{}', 0)`, [], "23514");

await db.query(`insert into public.payment_anomalies (kind, razorpay_payment_id, detail) values ('unknown_order', 'pay_X', 'x')`);
await expectError("payment_anomalies one row per (kind, payment)", `insert into public.payment_anomalies (kind, razorpay_payment_id, detail) values ('unknown_order', 'pay_X', 'again')`, [], "23505");
await expectError("payment_anomalies kind check", `insert into public.payment_anomalies (kind, detail) values ('nope', 'x')`, [], "23514");

await expectError("shipment_events provider-scoped dedupe",
  `insert into public.shipment_events (waybill, status, occurred_at, payload, provider) values ('DLV000001', 'Manifested', '2026-10-20T10:00:00Z', '{}', 'delhivery')`, [], "23505");
await db.query(`insert into public.shipment_events (waybill, status, status_code, occurred_at, payload, provider) values ('SR1', 'IN TRANSIT', '18', '2026-10-21T10:00:00Z', '{}', 'shiprocket')`)
  .then(() => ok("shiprocket event insert"), (e) => bad("shiprocket event", e.message));

// 7. The booking-claim predicate in SQL (semantics incl. NULL stage).
const claimSql = `update public.shipments set stage = 'booking', booking_started_at = now()
  where id = $1 and (stage is null or stage <> 'booking' or booking_started_at < $2) returning id`;
const sid = sh.rows.length ? (await db.query(`select id from public.shipments limit 1`)).rows[0].id : null;
const c1 = await db.query(claimSql, [sid, new Date(Date.now() - 300000).toISOString()]);
const c2 = await db.query(claimSql, [sid, new Date(Date.now() - 300000).toISOString()]);
const c3 = await db.query(claimSql, [sid, new Date(Date.now() + 1000).toISOString()]);
c1.rows.length === 1 && c2.rows.length === 0 && c3.rows.length === 1
  ? ok("claim predicate: first claims, concurrent second refused, stale claim reclaimable")
  : bad("claim predicate", JSON.stringify([c1.rows.length, c2.rows.length, c3.rows.length]));

// 8. NOT VALID status check on a pre-existing odd row (reviewer's concern).
await db.exec(`alter table public.orders drop constraint orders_status_chk;
  insert into public.orders (id, email, subtotal, status) values ('33333333-3333-3333-3333-333333333333', '', 1, 'legacy_odd');`);
await db.exec(fs.readFileSync(path.join(REPO, "payments-hardening.sql"), "utf8"));
try {
  await db.query(`update public.orders set fulfillment_status = 'Cancelled' where id = '33333333-3333-3333-3333-333333333333'`);
  bad("NOT VALID check vs legacy odd status", "update succeeded");
} catch (e) {
  ok("NOT VALID check DOES block updates of a row with an unexpected status (confirms the pre-check is needed)", e.code);
}

// 9. shipping-v3.sql: Shiprocket columns; the provider default stays 'delhivery'; historical rows untouched.
const legacy = await db.query(`select provider, waybill, manifest_url, pickup_status from public.shipments where waybill = 'DLV000001'`);
legacy.rows[0]?.provider === "delhivery" && legacy.rows[0]?.manifest_url === null && legacy.rows[0]?.pickup_status === null
  ? ok("v3: historical Delhivery shipment keeps provider='delhivery', new columns null")
  : bad("v3: historical shipment", JSON.stringify(legacy.rows));
await db.query(`insert into public.orders (id, email, subtotal, status) values ('44444444-4444-4444-4444-444444444444', 'a@b.in', 1999, 'paid')`);
const shDefault = await db.query(`select column_default from information_schema.columns where table_name = 'shipments' and column_name = 'provider'`);
/delhivery/.test(shDefault.rows[0]?.column_default ?? "") ? ok("v3: shipments.provider default stays 'delhivery'") : bad("v3: default provider", JSON.stringify(shDefault.rows));
// The code always writes provider explicitly — a Shiprocket row:
const fresh = await db.query(`insert into public.shipments (order_id, ref_no, provider) values ('44444444-4444-4444-4444-444444444444', 'x', 'shiprocket') returning provider`);
fresh.rows[0]?.provider === "shiprocket" ? ok("v3: an explicit provider='shiprocket' insert is kept") : bad("v3: explicit provider", JSON.stringify(fresh.rows));
await expectError("v3: pickup_status check", `update public.shipments set pickup_status = 'maybe'`, [], "23514");
await db.query(`update public.shipments set pickup_status = 'requested', package_length_cm = 30, package_breadth_cm = 25, package_height_cm = 4, shipping_charge = 61, manifest_url = 'm' where order_id = '44444444-4444-4444-4444-444444444444'`)
  .then(() => ok("v3: new shipment columns writable"), (e) => bad("v3 columns", e.message));
await db.query(`insert into public.whatsapp_notifications (order_id, event, template, to_phone, status, preview) values ('44444444-4444-4444-4444-444444444444', 'order_in_transit', '(none)', '+919876543210', 'simulated', 'Hi')`)
  .then(() => ok("v3: simulated tracking notification accepted"), (e) => bad("v3 simulated insert", e.message));
await expectError("v3: one notification per order+event incl. simulated",
  `insert into public.whatsapp_notifications (order_id, event, template, to_phone, status) values ('44444444-4444-4444-4444-444444444444', 'order_in_transit', '(none)', '+919876543210', 'simulated')`, [], "23505");
await expectError("v3: unknown event rejected",
  `insert into public.whatsapp_notifications (order_id, event, template, to_phone, status) values ('44444444-4444-4444-4444-444444444444', 'bogus_event', 'x', '', 'skipped')`, [], "23514");

// 10. shipping-v4.sql: order-created timestamp + checkout idempotency key.
await db.query(`update public.shipments set stage = 'order_created', provider_order_id = 'SR1', provider_order_created_at = now() where order_id = '44444444-4444-4444-4444-444444444444'`)
  .then(() => ok("v4: provider_order_created_at writable"), (e) => bad("v4 created_at", e.message));
const legacyV4 = await db.query(`select provider_order_created_at from public.shipments where waybill = 'DLV000001'`);
legacyV4.rows[0]?.provider_order_created_at === null ? ok("v4: historical shipment untouched (created_at null)") : bad("v4 legacy", JSON.stringify(legacyV4.rows));
await db.query(`insert into public.orders (email, subtotal, status, checkout_key) values ('a@b.in', 1999, 'cod_pending', 'ck-1')`)
  .then(() => ok("v4: order with checkout_key"), (e) => bad("v4 checkout_key", e.message));
await expectError("v4: duplicate checkout_key rejected", `insert into public.orders (email, subtotal, status, checkout_key) values ('a@b.in', 1999, 'cod_pending', 'ck-1')`, [], "23505");
await db.query(`insert into public.orders (email, subtotal, status) values ('a@b.in', 1, 'cod_pending'), ('a@b.in', 2, 'cod_pending')`)
  .then(() => ok("v4: many orders without a checkout_key still allowed"), (e) => bad("v4 null keys", e.message));

{
  const rc = await db.query(`select column_name, is_nullable, column_default from information_schema.columns where table_name = 'shipments' and column_name in ('recovered_from','recovered_at','recovered_by','recovered_reason','recovered_eligibility_reason') order by 1`);
  rc.rows.length === 5 && rc.rows.every((r) => r.is_nullable === "YES" && r.column_default === null)
    ? ok("v4: recovery columns added (nullable, no default)")
    : bad("v4 recovery columns", JSON.stringify(rc.rows));
  const legacy = await db.query(`select recovered_from, recovered_at, recovered_by, recovered_reason, recovered_eligibility_reason from public.shipments where waybill = 'DLV000001'`);
  Object.values(legacy.rows[0] ?? { x: 1 }).every((v) => v === null) ? ok("v4: existing shipment has no recovery marker") : bad("v4 recovery legacy", JSON.stringify(legacy.rows));
}
const evDefault = await db.query(`select column_default from information_schema.columns where table_name = 'shipment_events' and column_name = 'provider'`);
/delhivery/.test(evDefault.rows[0]?.column_default ?? "") ? ok("v4: shipment_events.provider default stays 'delhivery'") : bad("v4 events default", JSON.stringify(evDefault.rows));
// A database that ran an earlier draft of v3/v4 (defaults 'shiprocket') is put back by re-running them.
await db.exec(`alter table public.shipments alter column provider set default 'shiprocket';
  alter table public.shipment_events alter column provider set default 'shiprocket';`);
for (const f of ["shipping-v3.sql", "shipping-v4.sql"]) await db.exec(fs.readFileSync(path.join(REPO, f), "utf8"));
{
  const d = await db.query(`select table_name, column_default from information_schema.columns where table_name in ('shipments', 'shipment_events') and column_name = 'provider'`);
  d.rows.length === 2 && d.rows.every((r) => /delhivery/.test(r.column_default ?? ""))
    ? ok("v3/v4 re-run restore provider default 'delhivery' after an earlier 'shiprocket' draft")
    : bad("v3/v4 default restore", JSON.stringify(d.rows));
}
// cancel-order.sql re-run after shipping.sql must keep the courier statuses.
await db.exec(fs.readFileSync(path.join(REPO, "cancel-order.sql"), "utf8").replace(/create extension if not exists "?pgcrypto"?;/gi, ""));
await db.query(`update public.orders set fulfillment_status = 'Manifested' where id = '44444444-4444-4444-4444-444444444444'`)
  .then(() => ok("cancel-order.sql re-run keeps 'Manifested' allowed"), (e) => bad("cancel-order re-run", e.message));

// 11. inventory-v2.sql: never writes stock; reserve/release functions.
await db.exec(`
  insert into public.products (id, handle, title, color, fit, price, currency, sizes, stock) values
    ('p-zero', 'p-zero', 'Never stocked', 'x', 'x', 1000, 'INR', '{32}', 0),
    ('p-stock', 'p-stock', 'Has stock', 'x', 'x', 1000, 'INR', '{32}', 7)
  on conflict do nothing;`);
for (const run of [1, 2]) {
  try {
    await db.exec(fs.readFileSync(path.join(REPO, "inventory-v2.sql"), "utf8"));
    ok(`migration inventory-v2.sql (run ${run})`);
  } catch (e) {
    bad(`migration inventory-v2.sql (run ${run})`, e.message.slice(0, 300));
  }
}
const stocks = Object.fromEntries((await db.query(`select handle, stock from public.products where handle in ('p-zero','p-stock')`)).rows.map((r) => [r.handle, r.stock]));
stocks["p-zero"] === 0 && stocks["p-stock"] === 7
  ? ok("inventory: migration writes no stock (0 stays 0, 7 stays 7)")
  : bad("inventory migration changed stock", JSON.stringify(stocks));
const dm = (await db.query(`select to_regclass('public.data_migrations') as t`)).rows[0].t;
dm === null ? ok("inventory: no stock-initialisation step (no data_migrations table)") : bad("inventory init step present", String(dm));
await db.query(`update public.products set stock = 3 where handle = 'p-zero'`);
const ord = (await db.query(`insert into public.orders (email, subtotal, status) values ('a@b.in', 2000, 'cod_pending') returning id`)).rows[0].id;
await db.query(`insert into public.order_items (order_id, product_handle, title, size, fit, price, quantity) values ($1,'p-zero','x','32','x',1000,2), ($1,'p-stock','x','32','x',1000,1)`, [ord]);
const r1 = (await db.query(`select public.reserve_order_stock($1) as r`, [ord])).rows[0].r;
const afterR = Object.fromEntries((await db.query(`select handle, stock from public.products where handle in ('p-zero','p-stock')`)).rows.map((r) => [r.handle, r.stock]));
r1.ok === true && afterR["p-zero"] === 1 && afterR["p-stock"] === 6 ? ok("reserve: decrements every product of the order") : bad("reserve", JSON.stringify({ r1, afterR }));
const r2 = (await db.query(`select public.reserve_order_stock($1) as r`, [ord])).rows[0].r;
const afterR2 = (await db.query(`select stock from public.products where handle = 'p-zero'`)).rows[0].stock;
r2.already === true && afterR2 === 1 ? ok("reserve: idempotent (second call changes nothing)") : bad("reserve idempotent", JSON.stringify({ r2, afterR2 }));
const big = (await db.query(`insert into public.orders (email, subtotal, status) values ('a@b.in', 2000, 'cod_pending') returning id`)).rows[0].id;
await db.query(`insert into public.order_items (order_id, product_handle, title, size, fit, price, quantity) values ($1,'p-stock','x','32','x',1000,1), ($1,'p-zero','x','32','x',1000,5)`, [big]);
const r3 = (await db.query(`select public.reserve_order_stock($1) as r`, [big])).rows[0].r;
const afterR3 = Object.fromEntries((await db.query(`select handle, stock from public.products where handle in ('p-zero','p-stock')`)).rows.map((r) => [r.handle, r.stock]));
r3.ok === false && r3.shortfall?.[0]?.handle === "p-zero" && afterR3["p-stock"] === 6 && afterR3["p-zero"] === 1
  ? ok("reserve: shortfall → nothing taken (all-or-nothing rollback), shortfall reported")
  : bad("reserve shortfall", JSON.stringify({ r3, afterR3 }));
const rel1 = (await db.query(`select public.release_order_stock($1) as r`, [ord])).rows[0].r;
const rel2 = (await db.query(`select public.release_order_stock($1) as r`, [ord])).rows[0].r;
const afterRel = Object.fromEntries((await db.query(`select handle, stock from public.products where handle in ('p-zero','p-stock')`)).rows.map((r) => [r.handle, r.stock]));
rel1.released === true && rel2.released === false && afterRel["p-zero"] === 3 && afterRel["p-stock"] === 7
  ? ok("release: restores exactly once (second release is a no-op)")
  : bad("release", JSON.stringify({ rel1, rel2, afterRel }));
const relBig = (await db.query(`select public.release_order_stock($1) as r`, [big])).rows[0].r;
relBig.released === false ? ok("release: an order never reserved restores nothing") : bad("release unreserved", JSON.stringify(relBig));
await expectError("stock can't go negative", `update public.products set stock = -1 where handle = 'p-stock'`, [], "23514");
await db.query(`insert into public.payment_anomalies (kind, razorpay_order_id, detail) values ('out_of_stock', 'order_x', 'test')`)
  .then(() => ok("anomaly kind out_of_stock accepted"), (e) => bad("anomaly out_of_stock", e.message));
try {
  await db.exec(fs.readFileSync(path.join(REPO, "whatsapp-delivery.sql"), "utf8"));
  await db.exec(fs.readFileSync(path.join(REPO, "whatsapp-delivery.sql"), "utf8"));
  await db.query(`insert into public.whatsapp_message_status (wamid, kind, status) values ('wamid.1', 'otp', 'accepted')`);
  ok("whatsapp-delivery.sql (run twice) + insert");
} catch (e) {
  bad("whatsapp-delivery.sql", e.message.slice(0, 200));
}

// 12. stock-alerts.sql: one OPEN alert per product; resolved alerts kept.
try {
  for (const run of [1, 2]) await db.exec(fs.readFileSync(path.join(REPO, "stock-alerts.sql"), "utf8"));
  ok("stock-alerts.sql (run twice)");
  await db.query(`insert into public.stock_alerts (product_handle, stock, threshold) values ('p-stock', 4, 10)`);
  await expectError("stock-alerts: a second OPEN alert for the same product is rejected", `insert into public.stock_alerts (product_handle, stock, threshold) values ('p-stock', 3, 10)`, [], "23505");
  await db.query(`update public.stock_alerts set resolved_at = now() where product_handle = 'p-stock'`);
  await db.query(`insert into public.stock_alerts (product_handle, stock, threshold) values ('p-stock', 2, 10)`)
    .then(() => ok("stock-alerts: after resolution a NEW alert can open (history kept)"), (e) => bad("stock-alerts reopen", e.message));
} catch (e) {
  bad("stock-alerts.sql", e.message.slice(0, 200));
}

// 13. PRODUCTION REVERT (rollback/revert-to-pre-shiprocket.sql) on the fully migrated database:
//     the old code's shipment insert (no provider) must be Delhivery again; nothing is lost.
try {
  const before = Number((await db.query(`select count(*)::int as n from public.orders`)).rows[0].n);
  const beforeSh = Number((await db.query(`select count(*)::int as n from public.shipments`)).rows[0].n);
  for (const run of [1, 2]) await db.exec(fs.readFileSync(path.join(REPO, "rollback", "revert-to-pre-shiprocket.sql"), "utf8"));
  ok("rollback/revert-to-pre-shiprocket.sql (run twice)");
  const o = (await db.query(`insert into public.orders (email, subtotal, status) values ('rev@b.in', 1999, 'cod_pending') returning id`)).rows[0].id;
  const ins = await db.query(`insert into public.shipments (order_id, ref_no, status) values ($1::uuid, $2::text, 'pending') returning provider`, [o, String(o)]);
  ins.rows[0]?.provider === "delhivery" ? ok("revert: the OLD code's shipment insert (no provider) is Delhivery again") : bad("revert default", JSON.stringify(ins.rows));
  const sr = Number((await db.query(`select count(*)::int as n from public.shipments where provider = 'shiprocket'`)).rows[0].n);
  sr >= 1 ? ok("revert: Shiprocket-era shipments keep provider='shiprocket' (history preserved)") : bad("revert history", String(sr));
  const after = Number((await db.query(`select count(*)::int as n from public.orders`)).rows[0].n);
  const afterSh = Number((await db.query(`select count(*)::int as n from public.shipments`)).rows[0].n);
  after === before + 1 && afterSh === beforeSh + 1 ? ok("revert: no order or shipment lost") : bad("revert data loss", JSON.stringify({ before, after, beforeSh, afterSh }));
} catch (e) {
  bad("rollback revert", e.message.slice(0, 200));
}

for (const [s, n, d] of results) console.log(`${s}  ${n}${d ? "  — " + d : ""}`);
const failed = results.filter((r) => r[0] === "FAIL").length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
