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
