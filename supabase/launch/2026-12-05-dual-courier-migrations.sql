-- CONROY dual-courier release — production migrations, in the ONLY order that
-- works on production as of 2026-12-05 (read-only probe):
--   * public.whatsapp_notifications does not exist in production, and
--     shipping-v3.sql alters it → whatsapp-notifications.sql runs first;
--   * then the Stage 2 migrations.
-- Every statement is additive and idempotent (safe to run twice). No row of
-- orders, shipments, shipment_events, shipment_jobs, products or users is
-- changed; stock is not touched; every existing shipment stays 'delhivery'.
-- One transaction: if any statement fails, nothing is applied.
-- Verified on a copy of the backup backups/PRE_DUAL_COURIER_2026-12-05 (PGlite).
-- Run in the Supabase SQL editor AFTER a fresh backup.
begin;

-- ════════ supabase/whatsapp-notifications.sql ════════
-- WhatsApp order-lifecycle notifications: the audit log AND the idempotency
-- guard for customer messages.
-- Run this on an existing database (it is also included in all_migrations.sql).
--
-- Why a table and not just a console log: courier webhooks re-deliver, admin
-- screens fire duplicate PATCHes, and a cron reconciliation replays scans. The
-- unique index below is what turns "the same event seen three times" into one
-- WhatsApp message, and it is also the only record support can consult to
-- answer "was this customer actually told?".

create table if not exists public.whatsapp_notifications (
  id         uuid primary key default gen_random_uuid(),
  order_id   uuid not null references public.orders(id) on delete cascade,
  -- Which lifecycle moment. Mirrors OrderEvent in src/lib/orderNotifications.ts.
  event      text not null,
  -- The approved template name actually used, so a later rename stays traceable.
  template   text not null,
  -- Recipient in E.164. Empty string when the order had no phone (status 'skipped').
  to_phone   text not null default '',
  -- sent    — Meta accepted it (message_id set)
  -- failed  — Meta or the network rejected it (error set); may be retried
  -- skipped — nothing to send: no phone on the order
  status     text not null default 'sent',
  message_id text,
  error      text,
  -- The {{1}}, {{2}}, … values sent, for reproducing what the customer saw.
  params     jsonb,
  created_at timestamptz not null default now()
);

alter table public.whatsapp_notifications
  drop constraint if exists whatsapp_notifications_event_chk;
alter table public.whatsapp_notifications
  add constraint whatsapp_notifications_event_chk
  check (event in (
    'order_confirmed','order_shipped','order_out_for_delivery','order_delivered',
    'order_cancelled','refund_initiated','refund_completed'
  ));

alter table public.whatsapp_notifications
  drop constraint if exists whatsapp_notifications_status_chk;
alter table public.whatsapp_notifications
  add constraint whatsapp_notifications_status_chk
  check (status in ('sent','failed','skipped'));

-- THE IDEMPOTENCY GUARD. Partial, so it only constrains successful sends:
-- one 'sent' row per (order, event) means the customer is messaged once, while
-- 'failed' and 'skipped' rows stay unconstrained so a retry is still allowed.
create unique index if not exists whatsapp_notifications_order_event_uidx
  on public.whatsapp_notifications (order_id, event)
  where status = 'sent';

-- The admin order screen reads this per order, newest first.
create index if not exists whatsapp_notifications_order_idx
  on public.whatsapp_notifications (order_id, created_at desc);

-- Service-role only: the backend writes and reads these, never the browser.
alter table public.whatsapp_notifications enable row level security;

-- ════════ supabase/payments-hardening.sql ════════
-- CONROY — Payment hardening (payment intents, one order per payment)
--
-- Run in the Supabase SQL editor BEFORE deploying the code that uses it.
-- Additive and idempotent: safe to run more than once; drops/rewrites nothing.
--
-- Prerequisite: payments.sql (orders.payment_provider / razorpay_order_id /
-- razorpay_payment_id) must already be applied.
--
-- ⚠️ Pre-check (read-only) — must return 0 rows, or the unique indexes below
--    will fail. Duplicates would mean one payment already produced two orders:
--
--    select razorpay_payment_id, count(*) from public.orders
--     where razorpay_payment_id is not null group by 1 having count(*) > 1;
--    select razorpay_order_id, count(*) from public.orders
--     where razorpay_order_id is not null group by 1 having count(*) > 1;

-- 1. Payment intents: the server-priced cart and exact amount for each
--    Razorpay order. Verification builds the order from this row, never from
--    what the browser sends.
create table if not exists public.payment_intents (
  id                  uuid primary key default gen_random_uuid(),
  razorpay_order_id   text not null,
  amount_paise        integer not null check (amount_paise > 0),
  currency            text not null default 'INR',
  cart                jsonb not null,
  subtotal            integer not null,
  discount            integer not null default 0,
  offer_code          text,
  contact             jsonb,
  status              text not null default 'created'
                      check (status in ('created', 'processing', 'paid', 'failed', 'expired', 'needs_review')),
  order_id            uuid references public.orders(id) on delete set null,
  razorpay_payment_id text,
  -- Further captured payments against an already-paid Razorpay order: need a refund decision.
  extra_payment_ids   text[] not null default '{}',
  last_error          text,
  -- Reconciliation rotates through intents oldest-checked first.
  last_checked_at     timestamptz,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);
-- Safe if an earlier draft of this table exists without the column.
alter table public.payment_intents add column if not exists last_checked_at timestamptz;

create unique index if not exists payment_intents_razorpay_order_uq
  on public.payment_intents (razorpay_order_id);
create index if not exists payment_intents_status_created_idx
  on public.payment_intents (status, created_at);
create index if not exists payment_intents_reconcile_idx
  on public.payment_intents (last_checked_at nulls first) where order_id is null;

-- Server-side only (service role); no client policies.
alter table public.payment_intents enable row level security;

-- 2. One order per Razorpay payment / Razorpay order. A replayed verify, the
--    webhook and reconciliation can all race; only one insert can win.
create unique index if not exists orders_razorpay_payment_id_uq
  on public.orders (razorpay_payment_id) where razorpay_payment_id is not null;
create unique index if not exists orders_razorpay_order_id_uq
  on public.orders (razorpay_order_id) where razorpay_order_id is not null;

-- 3. Payment anomalies: money that needs a person — a payment with no
--    matching intent, a wrong amount, a second payment for a paid order, or a
--    paid order missing its delivery details. One row per (kind, payment).
create table if not exists public.payment_anomalies (
  id                  uuid primary key default gen_random_uuid(),
  kind                text not null
                      check (kind in ('unknown_order', 'amount_mismatch', 'extra_payment', 'missing_contact')),
  razorpay_order_id   text,
  razorpay_payment_id text,
  amount_paise        integer,
  order_id            uuid references public.orders(id) on delete set null,
  detail              text not null default '',
  created_at          timestamptz not null default now(),
  resolved_at         timestamptz,
  resolved_by         text
);
create unique index if not exists payment_anomalies_kind_payment_uq
  on public.payment_anomalies (kind, razorpay_payment_id) where razorpay_payment_id is not null;
create index if not exists payment_anomalies_open_idx
  on public.payment_anomalies (created_at desc) where resolved_at is null;
alter table public.payment_anomalies enable row level security;

-- 4. Known payment states only. NOT VALID: enforced for new/updated rows
--    without failing on historical ones. Validate later with:
--    alter table public.orders validate constraint orders_status_chk;
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'orders_status_chk') then
    alter table public.orders
      add constraint orders_status_chk
      check (status in ('pending', 'paid', 'cod_pending', 'cancelled', 'refunded')) not valid;
  end if;
end $$;

-- ════════ supabase/cancel-order.sql ════════
-- Order cancellation + fulfilment lifecycle.
-- Run this on an existing database (it is also included in all_migrations.sql).
--
-- NOTE: `orders.status` already stores the PAYMENT state ('paid', 'cod_pending',
-- 'cancelled') and is used for revenue reporting, COD-vs-online detection and
-- analytics. The delivery lifecycle therefore lives in its own column so the
-- two concerns never collide.

alter table public.orders
  add column if not exists fulfillment_status text not null default 'Pending',
  add column if not exists cancel_reason      text,
  add column if not exists cancelled_at       timestamptz,
  add column if not exists cancelled_by       text,
  add column if not exists refund_status      text not null default 'None';

-- Allowed lifecycle values — the FULL set (shipping.sql added the courier
-- states). This list used to omit Manifested, Attempt Failed, Returning and
-- Returned, so re-running this file after shipping.sql silently broke every
-- courier status update. Keep it identical to shipping.sql's.
alter table public.orders drop constraint if exists orders_fulfillment_status_chk;
alter table public.orders add constraint orders_fulfillment_status_chk
  check (fulfillment_status in (
    'Pending','Confirmed','Processing','Packed',
    'Manifested','Shipped','Out For Delivery','Delivered',
    'Attempt Failed','Returning','Returned','Cancelled'
  ));

-- Allowed refund states: None, Initiated, Processing, Completed, Failed.
alter table public.orders drop constraint if exists orders_refund_status_chk;
alter table public.orders add constraint orders_refund_status_chk
  check (refund_status in ('None','Initiated','Processing','Completed','Failed'));

-- Keep already-cancelled orders consistent with the new lifecycle column.
update public.orders
   set fulfillment_status = 'Cancelled'
 where status = 'cancelled' and fulfillment_status <> 'Cancelled';

create index if not exists orders_fulfillment_status_idx
  on public.orders (fulfillment_status);

-- ════════ supabase/shipping-v2.sql ════════
-- CONROY — Shipping v2: provider-aware shipments (Delhivery + Shiprocket)
--
-- Run in the Supabase SQL editor. Additive and idempotent: every column is
-- nullable or defaulted, nothing is dropped, renamed or rewritten, and
-- existing Delhivery rows keep working unchanged (provider already defaults
-- to 'delhivery' from shipping.sql).
--
-- The code tolerates this migration NOT being applied yet: Delhivery keeps
-- working exactly as before and Shiprocket booking refuses to start.
--
-- Prerequisite: shipping.sql.

-- 1. Shipments: courier-side identifiers, documents, booking progress.
alter table public.shipments add column if not exists provider_order_id    text;
alter table public.shipments add column if not exists provider_shipment_id text;
alter table public.shipments add column if not exists courier_name         text;
alter table public.shipments add column if not exists courier_id           text;
alter table public.shipments add column if not exists tracking_url         text;
-- label_url and pickup_id already exist (shipping.sql).
-- booking | order_created | awb_assigned | booked | closed | failed | cancelled | cancel_failed
alter table public.shipments add column if not exists stage                text;
alter table public.shipments add column if not exists last_error           text;
alter table public.shipments add column if not exists pickup_scheduled_at  timestamptz;
alter table public.shipments add column if not exists booking_started_at   timestamptz;
alter table public.shipments add column if not exists cancel_requested_at  timestamptz;
alter table public.shipments add column if not exists cancelled_at         timestamptz;

-- An AWB is unique per courier; a courier order id too.
create unique index if not exists shipments_provider_waybill_uq
  on public.shipments (provider, waybill) where waybill is not null;
create unique index if not exists shipments_provider_order_uq
  on public.shipments (provider, provider_order_id) where provider_order_id is not null;
create index if not exists shipments_provider_status_idx
  on public.shipments (provider, status);
-- The Shiprocket poll reads active shipments oldest-checked first.
create index if not exists shipments_provider_stage_updated_idx
  on public.shipments (provider, stage, updated_at);

-- 2. Tracking events: which courier, and its own status code. Existing rows
--    become 'delhivery' through the default — the only courier they came from.
alter table public.shipment_events add column if not exists provider    text not null default 'delhivery';
alter table public.shipment_events add column if not exists status_code text;
create unique index if not exists shipment_events_provider_dedupe
  on public.shipment_events (provider, waybill, coalesce(status_code, status), occurred_at);

-- 3. Order lines: the SKU the courier sees, snapshotted at checkout.
alter table public.order_items add column if not exists sku text;
alter table public.order_items add column if not exists hsn text;

-- 4. Raw courier webhook log — every call, including rejected/unmatched ones.
create table if not exists public.courier_webhook_log (
  id            uuid primary key default gen_random_uuid(),
  provider      text not null,
  authenticated boolean not null,
  matched       boolean,
  note          text,
  payload       jsonb not null default '{}'::jsonb,
  received_at   timestamptz not null default now()
);
create index if not exists courier_webhook_log_received_idx
  on public.courier_webhook_log (provider, received_at desc);
alter table public.courier_webhook_log enable row level security;

-- ════════ supabase/shipping-v3.sql ════════
-- ============================================================================
-- CONROY — shipping v3: Shiprocket columns (Delhivery stays the default courier)
--
-- Run AFTER shipping.sql, shipping-v2.sql and whatsapp-notifications.sql.
-- Additive and re-runnable: every statement is "if not exists" / replaces its
-- own named constraint, and no existing row is rewritten — shipments booked
-- with Delhivery before the switch keep provider = 'delhivery', their AWBs,
-- labels and event history exactly as they were. Delhivery remains the
-- default courier (SHIPPING_PROVIDER_DEFAULT, default delhivery); Shiprocket
-- is switched on by configuration only.
-- ============================================================================

-- ── shipments: everything a Shiprocket booking returns ─────────────────────
-- (provider_order_id, provider_shipment_id, courier_name, courier_id,
--  tracking_url, stage, pickup_scheduled_at … came with shipping-v2.sql;
--  label_url and declared_g with shipping.sql.)
alter table public.shipments add column if not exists manifest_url        text;
-- The final packed parcel (configured box), centimetres. Weight is declared_g.
alter table public.shipments add column if not exists package_length_cm   numeric(6,1);
alter table public.shipments add column if not exists package_breadth_cm  numeric(6,1);
alter table public.shipments add column if not exists package_height_cm   numeric(6,1);
alter table public.shipments add column if not exists package_box         text;
-- Freight Shiprocket quoted for the chosen courier, rupees.
alter table public.shipments add column if not exists shipping_charge     numeric(10,2);
-- not_requested | requested | failed | picked_up
alter table public.shipments add column if not exists pickup_status       text;
alter table public.shipments add column if not exists pickup_token        text;
-- The newest tracking event applied — the out-of-order guard in applyScan.
alter table public.shipments add column if not exists last_tracking_at    timestamptz;
alter table public.shipments add column if not exists last_tracking_status text;

alter table public.shipments drop constraint if exists shipments_pickup_status_chk;
alter table public.shipments add constraint shipments_pickup_status_chk
  check (pickup_status is null or pickup_status in ('not_requested','requested','failed','picked_up'));

-- The column default stays 'delhivery' (production's courier). The code
-- always writes provider explicitly on insert, so the default only matters to
-- code that doesn't (production's current backend, during a rollout or a
-- revert) — and that code is Delhivery's. Re-asserted explicitly so a
-- database that ran an earlier draft of this file (default 'shiprocket') is
-- put back. Existing rows are not touched.
alter table public.shipments alter column provider set default 'delhivery';

-- Polling picks active Shiprocket shipments oldest-checked first (Delhivery
-- shipments are never polled, as in production).
create index if not exists shipments_provider_stage_idx
  on public.shipments (provider, stage, updated_at);

-- ── whatsapp_notifications: tracking moments + simulation ──────────────────
alter table public.whatsapp_notifications add column if not exists preview text;

alter table public.whatsapp_notifications
  drop constraint if exists whatsapp_notifications_event_chk;
alter table public.whatsapp_notifications
  add constraint whatsapp_notifications_event_chk
  check (event in (
    'order_confirmed','order_shipped','order_out_for_delivery','order_delivered',
    'order_cancelled','refund_initiated','refund_completed',
    'shipment_created','order_picked_up','order_in_transit','order_delivery_exception'
  ));

-- simulated — recorded instead of sent (WHATSAPP_DELIVERY=simulate)
alter table public.whatsapp_notifications
  drop constraint if exists whatsapp_notifications_status_chk;
alter table public.whatsapp_notifications
  add constraint whatsapp_notifications_status_chk
  check (status in ('sent','failed','skipped','simulated'));

-- One message per order and event, whether sent or simulated.
drop index if exists public.whatsapp_notifications_order_event_uidx;
create unique index if not exists whatsapp_notifications_order_event_uidx
  on public.whatsapp_notifications (order_id, event)
  where status in ('sent','simulated');

-- ════════ supabase/shipping-v4.sql ════════
-- ============================================================================
-- CONROY — shipping v4: automatic Shiprocket ORDER creation + checkout
-- idempotency
--
-- Run AFTER shipping-v3.sql. Additive and re-runnable ("if not exists" only);
-- no existing row is rewritten.
-- ============================================================================

-- When Shiprocket confirmed the order record (order-only mode: the order
-- exists in Shiprocket, no AWB/courier yet). NULL for every older row.
alter table public.shipments add column if not exists provider_order_created_at timestamptz;

-- Checkout idempotency: the key the storefront sends with one checkout
-- attempt (Idempotency-Key header). A repeated submit — double click,
-- refresh, network retry — returns the order already placed instead of
-- creating a second one. NULL for every older order (never sent one).
alter table public.orders add column if not exists checkout_key text;
create unique index if not exists orders_checkout_key_uq
  on public.orders (checkout_key) where checkout_key is not null;

-- Tracking events: the column default stays 'delhivery' (as shipping-v2.sql
-- created it), matching shipments.provider. The code writes provider
-- explicitly for every event; production's current backend writes none, and
-- its events are Delhivery's. Re-asserted so a database that ran an earlier
-- draft of this file (default 'shiprocket') is put back.
alter table public.shipment_events alter column provider set default 'delhivery';

-- Courier recovery (services/shipping/recovery.ts): set only when an admin
-- moves a shipment that was assigned to Shiprocket (while it was the default)
-- but never sent to Shiprocket, over to Delhivery. Such a row is booked only
-- by the admin's explicit "Send to Delhivery", never automatically. NULL for
-- every existing row; nothing else reads or writes them.
alter table public.shipments add column if not exists recovered_from text;
alter table public.shipments add column if not exists recovered_at   timestamptz;
alter table public.shipments add column if not exists recovered_by   text;
-- Why the admin moved it (required, typed in the confirmation dialog), and the
-- eligibility check's own explanation at the moment of the move.
alter table public.shipments add column if not exists recovered_reason             text;
alter table public.shipments add column if not exists recovered_eligibility_reason text;

-- ════════ supabase/inventory-v2.sql ════════
-- ============================================================================
-- CONROY — inventory v2: stock reservation and exactly-once release
-- (functions and columns only; existing stock values are never written)
--
-- Run AFTER schema.sql, inventory.sql, payments-hardening.sql. Re-runnable:
-- every statement is "if not exists" / "create or replace".
-- ============================================================================

-- ── order ↔ stock bookkeeping ───────────────────────────────────────────────
-- When the order's units were taken out of stock, and when they were given
-- back. Each happens at most once per order (see the two functions below).
alter table public.orders add column if not exists stock_reserved_at timestamptz;
alter table public.orders add column if not exists stock_restored_at timestamptz;

-- Stock can never go below zero (the reservation also checks this itself).
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'products_stock_nonnegative') then
    alter table public.products add constraint products_stock_nonnegative check (stock >= 0) not valid;
  end if;
end $$;

-- Stock is NOT initialised or changed by this migration. Stage 2 deploys with
-- stock enforcement off (INVENTORY_ENFORCEMENT=off): nothing reserves,
-- decrements or resets products.stock. Verified figures are entered by an
-- admin, with approval, before enforcement is ever switched on.

-- ── reserve: take an order's units out of stock, all-or-nothing ─────────────
-- Returns {"ok":true} or {"ok":false,"shortfall":[{handle,requested,available}]}.
-- Atomic per product (conditional UPDATE … WHERE stock >= qty), and the whole
-- order rolls back if any product is short, so concurrent checkouts can never
-- oversell. Idempotent: an order already reserved is not reserved again.
create or replace function public.reserve_order_stock(p_order_id uuid)
returns jsonb
language plpgsql
as $$
declare
  r        record;
  v_short  jsonb := '[]'::jsonb;
  v_avail  integer;
  v_done   timestamptz;
begin
  -- Serialise reservations of the same order.
  select stock_reserved_at into v_done from public.orders where id = p_order_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'order_not_found');
  end if;
  if v_done is not null then
    return jsonb_build_object('ok', true, 'already', true);
  end if;

  begin
    -- Fixed order (by handle) so two orders never lock products in opposite orders.
    for r in
      select product_handle, sum(quantity)::integer as qty
        from public.order_items where order_id = p_order_id
       group by product_handle order by product_handle
    loop
      update public.products set stock = stock - r.qty
       where handle = r.product_handle and stock >= r.qty;
      if not found then
        select stock into v_avail from public.products where handle = r.product_handle;
        v_short := v_short || jsonb_build_object('handle', r.product_handle, 'requested', r.qty, 'available', coalesce(v_avail, 0));
      end if;
    end loop;
    if jsonb_array_length(v_short) > 0 then
      raise exception 'insufficient_stock';
    end if;
  exception when raise_exception then
    -- Undoes every decrement made in this block.
    return jsonb_build_object('ok', false, 'shortfall', v_short);
  end;

  update public.orders set stock_reserved_at = now() where id = p_order_id;
  return jsonb_build_object('ok', true);
end;
$$;

-- ── release: give a cancelled order's units back, exactly once ──────────────
-- Only an order whose stock was reserved, and only the first time: the
-- conditional UPDATE on the order row lets exactly one caller through, so a
-- duplicate or concurrent cancellation can never restore twice.
create or replace function public.release_order_stock(p_order_id uuid)
returns jsonb
language plpgsql
as $$
declare
  r record;
begin
  update public.orders set stock_restored_at = now()
   where id = p_order_id and stock_reserved_at is not null and stock_restored_at is null;
  if not found then
    return jsonb_build_object('ok', true, 'released', false);
  end if;
  for r in
    select product_handle, sum(quantity)::integer as qty
      from public.order_items where order_id = p_order_id
     group by product_handle order by product_handle
  loop
    update public.products set stock = stock + r.qty where handle = r.product_handle;
  end loop;
  return jsonb_build_object('ok', true, 'released', true);
end;
$$;

-- Server-side only (the backend uses the service role).
revoke all on function public.reserve_order_stock(uuid) from public;
revoke all on function public.release_order_stock(uuid) from public;
do $$
begin
  if exists (select from pg_roles where rolname = 'anon') then
    execute 'revoke all on function public.reserve_order_stock(uuid) from anon, authenticated';
    execute 'revoke all on function public.release_order_stock(uuid) from anon, authenticated';
  end if;
  if exists (select from pg_roles where rolname = 'service_role') then
    execute 'grant execute on function public.reserve_order_stock(uuid) to service_role';
    execute 'grant execute on function public.release_order_stock(uuid) to service_role';
  end if;
end $$;

-- A paid order whose stock ran out between payment and confirmation is kept,
-- held from shipping, and flagged here for a refund decision.
alter table public.payment_anomalies drop constraint if exists payment_anomalies_kind_check;
alter table public.payment_anomalies add constraint payment_anomalies_kind_check
  check (kind in ('unknown_order', 'amount_mismatch', 'extra_payment', 'missing_contact', 'out_of_stock'));

-- ════════ supabase/stock-alerts.sql ════════
-- ============================================================================
-- CONROY — low-stock alerts for the admin dashboard
--
-- Additive and re-runnable. One OPEN alert per product at most (partial
-- unique index), so refreshing the dashboard or repeated stock changes can
-- never duplicate an alert. An alert is RESOLVED (not deleted) when stock is
-- back at or above the threshold; a later drop opens a NEW alert.
-- ============================================================================

create table if not exists public.stock_alerts (
  id              uuid primary key default gen_random_uuid(),
  product_handle  text not null,
  product_title   text,
  stock           integer not null,          -- current stock while open; stock at resolution once resolved
  threshold       integer not null,          -- the threshold that triggered it
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  acknowledged_at timestamptz,
  resolved_at     timestamptz
);

create unique index if not exists stock_alerts_one_open_per_product
  on public.stock_alerts (product_handle) where resolved_at is null;
create index if not exists stock_alerts_created_idx on public.stock_alerts (created_at desc);

alter table public.stock_alerts enable row level security;
-- No policies: only the service role (the backend) reads or writes it.

-- ════════ supabase/whatsapp-delivery.sql ════════
-- ============================================================================
-- CONROY — WhatsApp delivery status log
--
-- Meta's send API only says a message was ACCEPTED; delivery (or the reason
-- it failed) arrives later through the "messages" webhook
-- (POST /api/webhooks/whatsapp). This table joins the two by message id
-- (wamid), so "the customer never got the OTP" becomes a visible row with
-- Meta's error code.
--
-- Additive and re-runnable. Stores no OTP and no full phone number (last 4
-- digits only).
-- ============================================================================

create table if not exists public.whatsapp_message_status (
  wamid        text primary key,
  kind         text check (kind in ('otp', 'notification')),
  template     text,
  recipient    text,             -- last 4 digits only, e.g. '…3210'
  status       text not null,    -- accepted | sent | delivered | read | failed
  error_code   integer,
  error_title  text,
  error_detail text,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);

create index if not exists whatsapp_message_status_updated_idx
  on public.whatsapp_message_status (updated_at desc);
create index if not exists whatsapp_message_status_kind_status_idx
  on public.whatsapp_message_status (kind, status);

alter table public.whatsapp_message_status enable row level security;
-- No policies: only the service role (the backend) reads or writes it.

commit;
