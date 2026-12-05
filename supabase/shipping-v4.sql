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
