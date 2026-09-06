-- ============================================================================
-- CONROY — indexes for the lookups that run on every request path.
--
-- These four columns are all filtered or sorted on in hot code but had no
-- index, so each query was a sequential scan over the whole table. That is
-- invisible at a few hundred rows and becomes the first thing to slow down as
-- orders accumulate.
--
--   orders(phone)        listOrdersByPhone — the customer's order history,
--                        loaded every time they open their account.
--   orders(created_at)   every admin listing orders by newest first.
--   orders(status)       revenue and the Paid / Payment-pending tabs.
--   shipments(order_id)  read on every cancellation, deletion, admin order
--                        view and shipment creation.
--
-- CONCURRENTLY is deliberately NOT used: it cannot run inside the transaction
-- the Supabase SQL editor wraps statements in. These tables are small enough
-- that the brief lock is not a concern; on a large table, run each statement
-- separately with CONCURRENTLY instead.
--
-- Safe to run more than once.
-- ============================================================================

-- Customer order history: filtered by phone, newest first.
create index if not exists orders_phone_created_idx
  on public.orders (phone, created_at desc);

-- Admin and analytics listings, which are almost always newest-first.
create index if not exists orders_created_at_idx
  on public.orders (created_at desc);

-- Payment-state filters and the revenue sum.
create index if not exists orders_status_idx
  on public.orders (status);

-- Every shipment lookup is "the shipments for this order".
create index if not exists shipments_order_id_idx
  on public.shipments (order_id);
