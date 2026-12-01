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

-- New tracking events are Shiprocket's (shipping-v3.sql already did this for
-- shipments.provider). Historical Delhivery events keep their value.
alter table public.shipment_events alter column provider set default 'shiprocket';
