# Shipping — Shiprocket

Shiprocket is CONROY's only courier integration. Delhivery's API integration
has been retired: shipments booked with Delhivery before the switch keep their
records (`shipments.provider = 'delhivery'`) and stay readable in the admin
panel, but nothing calls the Delhivery API any more.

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

## Package weight and dimensions

Never guessed. The parcel weight is the sum of every unit's `products.weight_g`
plus the chosen box's own weight; its dimensions are that box's outer size.
Boxes are configured in `SHIPPING_PACKAGES` (JSON) — the smallest box whose
`maxUnits` holds the order is used. Missing product weights, no configured
boxes, or no box big enough all stop the booking with an error naming what is
missing (`shipments.last_error`, visible in the admin panel).

## Tracking and WhatsApp

Shiprocket status codes map to `orders.fulfillment_status` and to customer
moments (`status-map.ts`): picked up, in transit, out for delivery, delivered,
delivery exception. Each moment produces at most one WhatsApp message per order
(unique index on `whatsapp_notifications (order_id, event)`).

Approved templates in use: order confirmed, shipped (sent with the AWB),
out for delivery, delivered, cancelled, refunds. Shipment created, picked up,
in transit and delivery exception have **no approved template yet**: recorded
under simulation, skipped in live delivery until a template name is configured.

## Historical Delhivery shipments

Readable (AWB, label, events, a public tracking link); never polled; the old
`/api/webhooks/delhivery/*` endpoint is gone. Cancelling an order whose
Delhivery shipment is still live is refused with an instruction to cancel it
in the Delhivery panel. An order with a pre-switch Delhivery attempt that never
got an AWB is booked with Shiprocket only after an admin confirms nothing was
booked at Delhivery (`POST /api/admin/orders/:id/shipment` with
`{ "confirmNoDelhiveryBooking": true }`).

## Database

Run `supabase/shipping-v3.sql` after `shipping.sql`, `shipping-v2.sql` and
`whatsapp-notifications.sql`. Additive and re-runnable; existing rows are not
rewritten. Checked against PostgreSQL 16 by `npm run check:migrations`.

## Commands

```bash
npm test                 # all tests: in-memory DB, mocks, network blocked
npm run typecheck && npm run typecheck:test
npm run e2e:local        # one complete order end to end, printed (PII masked)
npm run check:migrations # SQL migrations on a throwaway PostgreSQL (PGlite)
```

## Before going live

Supply and approve: `SHIPPING_PACKAGES` (real boxes), `products.weight_g` for
every product, the Shiprocket pickup-location nickname + PIN code, the API
user, the webhook token, and whether HSN / GST rate should be sent. Then set
`SHIPROCKET_MODE=live` and, only when ready to book real parcels,
`SHIPROCKET_LIVE_BOOKING_ENABLED=true`.
