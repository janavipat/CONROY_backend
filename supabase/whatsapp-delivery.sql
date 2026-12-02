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
