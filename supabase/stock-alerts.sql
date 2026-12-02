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
