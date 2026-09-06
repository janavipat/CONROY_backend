-- ============================================================================
-- CONROY — shared OTP storage and rate limiting.
--
-- Both replace per-process memory, which does not survive on serverless. A
-- login code saved by one instance could not be verified by another, so sign-in
-- failed intermittently — and got worse as traffic grew and more instances were
-- started. The rate limiter had the same flaw: each instance counted only its
-- own requests, so the effective limit was the configured one multiplied by
-- however many instances happened to be running.
--
-- Safe to run more than once.
-- ============================================================================

-- ── One-time passwords ──────────────────────────────────────────────────────
--
-- One row per phone: requesting a new code replaces the old one, which is the
-- behaviour the in-memory version had.
--
-- The code is stored as a SHA-256 hash. A one-time six-digit code is low value,
-- but it is still a credential, and the table sits in the same database as the
-- orders — there is no reason for a database dump to contain live codes.
create table if not exists public.otp_codes (
  phone       text primary key,
  code_hash   text        not null,
  expires_at  timestamptz not null,
  attempts    integer     not null default 0,
  created_at  timestamptz not null default now()
);

-- Expired rows are cleaned opportunistically on write; this keeps that cheap.
create index if not exists otp_codes_expires_idx
  on public.otp_codes (expires_at);

alter table public.otp_codes enable row level security;
-- No policies: only the API (service role) may read or write codes. The anon
-- key must never be able to read this table.

-- ── Rate limiting ───────────────────────────────────────────────────────────
--
-- A fixed window per key. Deliberately applied only to the endpoints worth the
-- write it costs — sending an OTP spends money on WhatsApp, and order creation
-- talks to a courier — rather than to every request, where the extra write
-- would cost more than the protection is worth.
create table if not exists public.rate_limits (
  key           text        primary key,
  window_start  timestamptz not null default now(),
  count         integer     not null default 0
);

create index if not exists rate_limits_window_idx
  on public.rate_limits (window_start);

alter table public.rate_limits enable row level security;

-- Counting has to be atomic, or two simultaneous requests both read the same
-- value and both decide they are under the limit. INSERT .. ON CONFLICT DO
-- UPDATE takes a row lock, so concurrent callers queue rather than race.
--
-- Returns true when the caller is allowed to proceed.
create or replace function public.bump_rate_limit(
  p_key      text,
  p_window_s integer,
  p_max      integer
) returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_count integer;
begin
  insert into public.rate_limits as r (key, window_start, count)
  values (p_key, now(), 1)
  on conflict (key) do update
    set
      -- A window older than p_window_s starts again from this request.
      window_start = case
        when r.window_start < now() - make_interval(secs => p_window_s)
          then now()
        else r.window_start
      end,
      count = case
        when r.window_start < now() - make_interval(secs => p_window_s)
          then 1
        else r.count + 1
      end
  returning r.count into v_count;

  return v_count <= p_max;
end;
$$;

revoke all on function public.bump_rate_limit(text, integer, integer) from public, anon;
