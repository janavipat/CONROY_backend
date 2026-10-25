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
                      check (status in ('created', 'processing', 'paid', 'failed', 'expired')),
  order_id            uuid references public.orders(id) on delete set null,
  razorpay_payment_id text,
  -- Further captured payments against an already-paid Razorpay order: need a refund decision.
  extra_payment_ids   text[] not null default '{}',
  last_error          text,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);

create unique index if not exists payment_intents_razorpay_order_uq
  on public.payment_intents (razorpay_order_id);
create index if not exists payment_intents_status_created_idx
  on public.payment_intents (status, created_at);

-- Server-side only (service role); no client policies.
alter table public.payment_intents enable row level security;

-- 2. One order per Razorpay payment / Razorpay order. A replayed verify, the
--    webhook and reconciliation can all race; only one insert can win.
create unique index if not exists orders_razorpay_payment_id_uq
  on public.orders (razorpay_payment_id) where razorpay_payment_id is not null;
create unique index if not exists orders_razorpay_order_id_uq
  on public.orders (razorpay_order_id) where razorpay_order_id is not null;

-- 3. Known payment states only. NOT VALID: enforced for new/updated rows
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
