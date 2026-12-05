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
