-- ============================================================================
-- CONROY — inventory v2: stock reservation, exactly-once release, and a
-- one-time initial stock for products that never had stock set
--
-- Run AFTER schema.sql, inventory.sql, payments-hardening.sql. Re-runnable:
-- every statement is "if not exists" / "create or replace", and the one-time
-- data step is recorded in data_migrations so it never runs twice.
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

-- ── one-time data steps ─────────────────────────────────────────────────────
create table if not exists public.data_migrations (
  id         text primary key,
  applied_at timestamptz not null default now(),
  detail     jsonb
);
alter table public.data_migrations enable row level security;

-- Initial stock: 50 for every product whose stock was never set.
--
-- products.stock is NOT NULL DEFAULT 0, and nothing ever decremented stock
-- before this migration, so 0 means "never set" (products were deliberately
-- added with 0 rather than a guessed figure). Every value > 0 is preserved.
-- Runs ONCE: recorded in data_migrations; later runs, restarts and deploys
-- never reset stock again, even for a product that later sells out to 0.
-- ⚠️ Review the list first (pre-check below) — a product an admin set to 0
-- on purpose would also be raised to 50.
--
-- Pre-check (read-only):
--   select handle, title, stock from public.products where coalesce(stock, 0) = 0 order by handle;
do $$
declare
  v_updated integer := 0;
  v_kept    integer := 0;
  v_handles jsonb;
begin
  if exists (select 1 from public.data_migrations where id = 'initial-stock-50') then
    return;
  end if;

  select coalesce(jsonb_agg(handle order by handle), '[]'::jsonb) into v_handles
    from public.products where coalesce(stock, 0) = 0;
  update public.products set stock = 50 where coalesce(stock, 0) = 0;
  get diagnostics v_updated = row_count;
  select count(*) into v_kept from public.products where stock > 0 and not (v_handles ? handle);

  insert into public.data_migrations (id, detail)
  values ('initial-stock-50', jsonb_build_object('set_to_50', v_updated, 'already_had_stock', v_kept, 'handles', v_handles));
end $$;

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
