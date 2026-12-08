# Shipping — Shiprocket (default for new orders) and Delhivery (existing shipments)

Two courier integrations, side by side:

- **New shipments** use `SHIPPING_PROVIDER_DEFAULT` — `shiprocket` (the target)
  or `delhivery`. When unset, `LAUNCH_DEFAULT_SHIPPING_PROVIDER` in
  `src/config/env.ts` applies — `delhivery` until Shiprocket can ship in
  production (migrations run, `SHIPROCKET_*` set, every product's `weight_g` and
  `SHIPPING_PACKAGING` set).
- **An existing shipment** is always handled by the courier on its row
  (`shipments.provider`; missing/unknown = Delhivery) — booking retries,
  tracking, cancellation and webhooks — whatever the default says.

Delhivery is production's courier and behaves exactly as on `origin/main`
(312e740): the API files under `lib/shipping/providers/delhivery/` are
production's verbatim, one booking call (`POST /api/cmu/create.json`), weight =
Σ(`products.weight_g` || 650 g) × quantity, no dimensions, the webhook
`POST /api/webhooks/delhivery/:token` (`DELHIVERY_WEBHOOK_TOKEN`), no polling.
`test/delhivery-equivalence.test.ts` runs production's own code side by side
with this branch and compares the exact Delhivery requests. With the default,
Shiprocket is never contacted (`test/shiprocket-dormant.test.ts`).

A shipment's courier never changes by itself, and a Shiprocket failure never
falls back to Delhivery: the order is kept with a clear error for the admin to
retry with Shiprocket (`test/dual-courier.test.ts`).

**Automatic step vs admin (Shiprocket).** When a COD order is saved, or a
prepaid order's payment is verified, the job creates the Shiprocket order
(`SHIPROCKET_AUTO_BOOKING=order`, the default) and stops. In the admin panel:
`GET /api/admin/orders/:id/shipment/couriers` lists couriers for the order's
real parcel (read-only); `POST …/shipment/awb {courierId}` assigns that courier
and generates the AWB on the SAME Shiprocket order (idempotent: an order with
an AWB keeps it); then label, pickup, manifest, tracking and cancel. Both
routes refuse Delhivery shipments (422) — those keep Delhivery's own actions.
`SHIPROCKET_AUTO_BOOKING=awb` makes the automatic step go on to the AWB.

The rest of this page describes the Shiprocket flow, used only for shipments
whose provider is `shiprocket`.

## Flow

```
checkout ─► payment confirmed (Razorpay verify / webhook / COD)
   └─► shipment_jobs "create" (queued + one immediate attempt; cron retries)
         └─► createShipmentForOrder()            services/shipping/createShipment.ts
               payment gate · address · package (real weights + configured box)
               shipment row written and claimed BEFORE any API call
               └─► Shiprocket                    lib/shipping/providers/shiprocket/
                     payload built + validated   payload.ts
                     serviceability → courier    courier.ts
                     create order                orders.ts   POST /orders/create/adhoc
                     assign AWB                  courier.ts  POST /courier/assign/awb
                     label                       documents.ts POST /courier/generate/label
                     pickup → manifest           courier.ts / documents.ts
tracking ─► POST /api/webhooks/courier/ship-events (x-api-key) and the poll
   └─► applyScan(): dedupe · out-of-order guard · forward-only · notify once
```

Every step is idempotent on the CONROY order id: a retry resumes from the
recorded Shiprocket order/shipment instead of creating another, and an order
with an AWB is never booked again.

## Safety switches (`src/config/env.ts`)

| Setting | Default | Meaning |
|---|---|---|
| `SHIPROCKET_MODE` | `mock` | `mock` = in-process fake, no network. `live` = the real API. `off` = everything refused. |
| `SHIPROCKET_NONPROD_LIVE_APPROVED` | `false` | Shiprocket has no sandbox; outside production, `live` is refused without this. |
| `SHIPROCKET_LIVE_BOOKING_ENABLED` | `false` | Required for any real create/AWB/pickup/label/cancel. |
| `SHIPROCKET_PICKUP_ENABLED` | `false` | Live pickup + manifest after the AWB (mock always runs them). |
| `WHATSAPP_DELIVERY` | prod `live`, else `simulate` | `simulate` records messages in `whatsapp_notifications` and sends nothing. |

In production, `SHIPROCKET_MODE=mock` refuses to book: a simulated AWB can
never reach a real customer.

## Package weight and dimensions (Shiprocket only)

Never guessed (Delhivery keeps production's 650 g-per-unit fallback and sends
no dimensions). CONROY packs one plastic bag per item. The parcel weight is the
sum of every unit's `products.weight_g` plus one empty bag's weight per unit;
its dimensions are the MEASURED packed size for that number of bags. Both come
from `SHIPPING_PACKAGING` (JSON: `bagWeightG` and `parcels` for 1, 2, 3 bags).
Missing product weights, no packaging configured, or more bags than a measured
size exists for all stop the booking with an error naming what is missing
(`shipments.last_error`, visible in the admin panel).

## Tracking and WhatsApp

Shiprocket status codes map to `orders.fulfillment_status` and to customer
moments (`status-map.ts`): picked up, in transit, out for delivery, delivered,
delivery exception. Each moment produces at most one WhatsApp message per order
(unique index on `whatsapp_notifications (order_id, event)`).

Approved templates in use: order confirmed, shipped (sent with the AWB),
out for delivery, delivered, cancelled, refunds. Shipment created, picked up,
in transit and delivery exception have **no approved template yet**: recorded
under simulation, skipped in live delivery until a template name is configured.

## Delhivery shipments once Shiprocket is the default

They stay with Delhivery: tracked, cancelled and updated by webhook through
Delhivery, never polled. A Delhivery attempt that never got an AWB is retried
with Delhivery; an admin can instead move it to Shiprocket — only while
Shiprocket is the default — after confirming nothing was booked at Delhivery
(`POST /api/admin/orders/:id/shipment` with `{ "confirmNoDelhiveryBooking": true }`).

Pickup, manifest and serviceability are Shiprocket steps: for a Delhivery
shipment the admin endpoints answer "not applicable" without calling anyone.

## Database

Run `supabase/shipping-v3.sql` after `shipping.sql`, `shipping-v2.sql` and
`whatsapp-notifications.sql`. Additive and re-runnable; existing rows are not
rewritten. The `provider` column defaults stay `'delhivery'`; the code always
writes the provider explicitly. Checked against PostgreSQL 16 by `npm run check:migrations`.

## Commands

```bash
npm test                 # all tests: in-memory DB, mocks, network blocked
npm run typecheck && npm run typecheck:test
npm run e2e:local        # one complete order end to end, printed (PII masked)
npm run check:migrations # SQL migrations on a throwaway PostgreSQL (PGlite)
```

## Before going live

Supply and approve: `SHIPPING_PACKAGING` (bag weight, measured packed sizes), `products.weight_g` for
every product, the Shiprocket pickup-location nickname + PIN code, the API
user, the webhook token, and whether HSN / GST rate should be sent. Then set
`SHIPROCKET_MODE=live` and, only when ready to book real parcels,
`SHIPROCKET_LIVE_BOOKING_ENABLED=true`. Then select Shiprocket for new orders:
`SHIPPING_PROVIDER_DEFAULT=shiprocket` in the deployment (or
`LAUNCH_DEFAULT_SHIPPING_PROVIDER = "shiprocket"` in one reviewed commit).
Switching between the two never strands a shipment (each stays with the
courier on its row).

**Database first.** This release's backend needs its migrations BEFORE it is
deployed: without `payment_intents` (payments-hardening.sql) online payment
fails closed. Production (probe of 2026-12-05) also lacks
`whatsapp_notifications`, which shipping-v3.sql alters — so run the single
ordered bundle `supabase/launch/2026-12-05-dual-courier-migrations.sql`
(one transaction, idempotent, verified on a backup copy) in the Supabase SQL
editor, after a fresh backup. `test/launch-defaults.test.ts` covers the
release on production's un-migrated schema and with nothing configured.

## Production status (2026-12-09)

- The migration bundle is applied to production (2026-12-06; read-only verification 27/27).
- New orders go to Shiprocket:
  - `SHIPPING_PROVIDER_DEFAULT=shiprocket`, `SHIPROCKET_MODE=live`;
  - `SHIPROCKET_LIVE_ORDER_CREATE_ENABLED=true` with `SHIPROCKET_AUTO_BOOKING=order`: the Shiprocket order record only.
- `SHIPROCKET_LIVE_BOOKING_ENABLED=false` and `SHIPROCKET_PICKUP_ENABLED=false`: no automatic AWB, label, pickup or manifest. An admin assigns the courier/AWB from the order page.
- Existing shipments keep the courier on their row. Delhivery history is untouched.
- Packaging (`SHIPPING_PACKAGING`): poly mailers, one per item. 35 × 28 × 5 cm per bag; N bags travel as one parcel 35 × 28 × 5N cm (configured for 1–5). These are operational defaults, not measured sizes.
  - `bagWeightG: 0`: the per-item fallback already stands for a packed item.
  - `fallbackItemWeightG: 650`: production's existing Delhivery rule, used for every product without `products.weight_g`, logged per order.
- Record real weights in `products.weight_g` to replace the fallback. A real weight always wins.
- Customer auth: `CUSTOMER_SESSION_SECRET` with `CUSTOMER_AUTH_MODE=enforce`.
