-- ============================================================================
-- CONROY — PRODUCTION REVERT: database step (back to the pre-Shiprocket code,
-- git tag CONROY_PRE_SHIPROCKET_DEPLOYMENT: backend 5cb8cbe, Delhivery courier)
--
-- Run ONLY together with redeploying the tagged backend + frontend.
--
-- Deliberately NOT a "restore the old backup": every migration of this
-- deployment is additive (new nullable columns, new tables, new functions,
-- new indexes), and the old code ignores all of them — so they are KEPT, and
-- every order, payment, customer and stock change made after the deployment
-- is preserved. Only behaviour the old code depends on is put back:
--
--  1. shipments.provider / shipment_events.provider default back to
--     'delhivery' — the old code inserts shipment rows WITHOUT a provider, so
--     with the new default ('shiprocket') its Delhivery shipments would be
--     mislabelled.
--
-- Shipments created by the new code keep provider = 'shiprocket' (true
-- history). The old code cannot track or cancel those: list them with the
-- query at the end and handle them in the Shiprocket panel.
-- Re-runnable.
-- ============================================================================

alter table public.shipments alter column provider set default 'delhivery';
do $$
begin
  if exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'shipment_events' and column_name = 'provider') then
    execute 'alter table public.shipment_events alter column provider set default ''delhivery''';
  end if;
end $$;

-- After the revert — Shiprocket shipments the old code can't manage (read-only):
--   select s.order_id, s.provider_order_id, s.waybill, s.status, o.fulfillment_status
--     from public.shipments s join public.orders o on o.id = s.order_id
--    where s.provider = 'shiprocket' and coalesce(s.stage, '') not in ('cancelled')
--    order by s.created_at;
