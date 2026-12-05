# Shipping providers (Delhivery + Shiprocket) and payment hardening

**Branches**

| Repo | Branch | Base |
|---|---|---|
| Backend | `feat/shiprocket-provider` | production `origin/main` `c778ddf` |
| Frontend | `feat/customer-session-auth` | production `main` `9a801d0` |

**Status:** implemented and tested locally. **Not deployed.**

- No production data, credentials, webhooks or Git history were touched.
- Live Shiprocket booking and pickup are **disabled by default**.

This revision includes the fixes from `CONROY_PreDeployment_Review.md` (F1–F15).

---

## 1. Architecture in one page

**Payments** — `services/payments/razorpayPayments.ts`

1. `POST /payments/razorpay/order` stores a **payment intent**: the server-priced cart, the exact amount, and the contact and delivery details.
2. Every confirmation path — browser `verify`, the Razorpay webhook, reconciliation — goes through `confirmRazorpayPayment`. It:
   1. fetches the payment from Razorpay;
   2. requires it to be captured, for the same order, with the same amount and currency;
   3. claims the intent (a conditional update);
   4. creates **one** order from the stored cart (unique `razorpay_payment_id` / `razorpay_order_id`);
   5. releases the claim;
   6. books the shipment (bounded wait) and sends the confirmation.
3. **Concurrency:** a concurrent caller waits briefly for the order instead of failing.
4. **Missing delivery details:** a webhook waits up to 30 minutes for the browser to supply them; after that the order is created and flagged. `verify` fills missing details on an existing order and revives its shipment job.
5. **Needs a person:** unknown, mismatched and duplicate payments, and paid orders missing contact, are recorded in `payment_anomalies`.

**Customer auth** — `lib/customerSession.ts`, `middleware/customerAuth.ts`

- Signed sessions (HMAC-SHA256) issued at OTP verification.
- `CUSTOMER_AUTH_MODE` = `off` | `soft` (default) | `enforce`. See §6 for the staged rollout.
- With a valid session, the request's phone is replaced by the session's phone, and looking up another customer's records returns 404 in every mode.
- OTP test mode can **never** be on in production.

**Shipping** — `lib/shipping/*`, `services/shipping/*`

- **Provider per shipment:** every action uses `shipments.provider`; `SHIPPING_PROVIDER_DEFAULT` affects only new shipments.
- **Booking** (`createShipmentForOrder`):
  - payment gate (COD, or verified-paid);
  - address and eligibility checks;
  - a claimed row (with a quoted-timestamp claim filter);
  - an existing-booking lookup after any earlier attempt, including a stale abandoned one;
  - resume of partial progress;
  - cancellation-race guard;
  - an admin "switch courier" option only for rows no courier holds (Delhivery is asked first).
- **Delhivery:** unchanged behaviour and payload.
- **Shiprocket:**
  - serviceability → adhoc order → AWB → label;
  - pickup only with `SHIPROCKET_PICKUP_ENABLED`, or explicitly via the admin API;
  - every write gated by `SHIPROCKET_MODE=live` **and** `SHIPROCKET_LIVE_BOOKING_ENABLED=true`.
- **Webhooks** (`/webhooks/courier/ship-events`):
  - `x-api-key` checked in constant time;
  - final statuses re-confirmed through tracking before they're applied;
  - provider-scoped de-duplication and compare-and-set.
- **Poll:** active Shiprocket shipments only, rotated.

**Cron and drain** — `services/cron.ts`

- Shipment jobs run **first**.
- Reconciliation (with a time budget) and the Shiprocket poll follow, each isolated: a failure is reported, never thrown.

---

## 2. Review findings → fixes

| # | Finding | Fix | Test |
|---|---|---|---|
| F1 | Default config broke checkout for the current frontend | `CUSTOMER_AUTH_MODE` defaults to **`soft`**; legacy requests keep working; a signed session is always honoured | `compat-soft.test.ts` (old and new frontend) |
| F1b | Missing secret in production | `enforce` without a 32+ character secret → **process exits** in production; `soft` → sessions off and a warning | `startup-guards.test.ts` |
| F2 | OTP test mode could mint sessions | `otpMock` is forced off when `NODE_ENV=production` | `startup-guards.test.ts` |
| F3 | 409 / timeouts after a successful payment | Claim released before booking; a concurrent caller waits up to 8 s; booking wait 5 s on the payment path; frontend retries verify (idempotent), 30 s timeout | `payments-edge.test.ts` (verify vs webhook, all three sources concurrently) |
| F4 | Webhook orders without contact | Intent stores contact (new frontend); webhook defers while details are missing (30 min grace), then creates and flags; verify fills missing fields and revives the dead shipment job | `payments-edge.test.ts`, `compat-soft.test.ts` |
| F5 | Reconciliation could block Delhivery jobs | `runMaintenancePass`: shipments first; each step isolated | `shipping-edge.test.ts` (reconcile throws → Delhivery job still runs) |
| F6 | Unquoted timestamp in `.or()` | `claimableFilter` double-quotes it | `supabase-query.test.ts` (real supabase-js request); PostgreSQL semantics in `scripts/check-migrations.mjs` |
| F7 | Pre-release payments lost silently | `unknown_order` anomaly plus a loud log; webhook acknowledged | `payments-edge.test.ts` |
| F8 | Expired intent never confirmable | `expired` is claimable; reconciliation still checks expired intents for 7 days | `payments-edge.test.ts` |
| F9 | Reconciliation starvation | Round-robin by `last_checked_at`, time budget, `needs_review` excluded | `payments-edge.test.ts` |
| F10 | Poll starved by finished shipments | Only stages `awb_assigned` / `booked`; final status → `stage='closed'`; rows rotated | `shipping-edge.test.ts` |
| F11 | A stale booking claim wasn't treated as a previous attempt | Any staged row triggers the courier lookup | `shipping-edge.test.ts` |
| F12 | Admin switch could double-ship | Refused while booked or mid-booking; Delhivery's existing booking is adopted instead | `shipping-edge.test.ts` |
| F13 | Duplicate on `razorpay_order_id` looped | Falls back to looking the order up by `razorpay_order_id`; extra payment recorded | `payments-edge.test.ts` |
| F14 | Stale cancel flag | `stopShipments` clears its own flags when blocked; callers clear them when their order write fails | `shipping-edge.test.ts` |
| F15 | Unauthenticated webhook bodies stored | Only the byte count is stored for rejected calls | `shipping-edge.test.ts` |

**Also new**

- Shiprocket login failure is a **permanent** `AUTH` error (not retried forever).
- Token lifetime is read from the JWT `exp` claim.
- Read-only GETs are retried on 429/5xx/network errors; writes never are.
- A malformed reply to a write is retryable and recovered through `findExisting`.
- Invalid phone or pincode, or non-INR currency, is refused before any API call.
- `shipments.last_error` records the reason for a failure.

---

## 3. Shiprocket API flows

Paths are from the official docs, apidocs.shiprocket.in (Postman collection).

| Flow | Endpoint | Implemented | Mocked in tests |
|---|---|---|---|
| Login, token | `POST /v1/external/auth/login` → JWT Bearer | Yes; cached; expiry from `exp` (max 9 days); re-login on 401 | Yes (`shiprocket-transport.test.ts`) |
| Serviceability / courier choice | `GET /v1/external/courier/serviceability/` | Yes; policy recommended / cheapest / fastest / fixed; COD filtering | Yes |
| Create order | `POST /v1/external/orders/create/adhoc` | Yes; billing = shipping address, SKU, units, price, discount, sub_total, L/B/H, weight in kg | Yes |
| Find existing | `GET /v1/external/orders?search=<our order id>` | Yes (idempotency) | Yes |
| Assign AWB | `POST /v1/external/courier/assign/awb` | Yes | Yes |
| Pickup | `POST /v1/external/courier/generate/pickup` | Yes; **opt-in** (`SHIPROCKET_PICKUP_ENABLED`) or `POST /api/admin/orders/:id/shipment/pickup` | Yes |
| Label | `POST /v1/external/courier/generate/label` | Yes (best-effort) | Yes |
| Cancel | `POST /v1/external/orders/cancel`; `POST /v1/external/orders/cancel/shipment/awbs` | Yes (structured outcomes) | Yes |
| Tracking | `GET /v1/external/courier/track/awb/{awb}` | Yes (admin tracking, poll, final-status confirmation) | Yes |
| Tracking webhook | panel-configured POST, `x-api-key` | Yes, at `/api/webhooks/courier/ship-events` | Yes |

**Not implemented (out of scope / later):** manifests, invoices, NDR actions, return (reverse) orders, wallet balance.

---

## 4. Database migrations

Run in the Supabase SQL editor, **in this order, before deploying**.

1. `supabase/payments-hardening.sql` — run the pre-check queries in its header first.
   - `payment_intents` (incl. `needs_review`, `last_checked_at`);
   - `payment_anomalies`;
   - unique partial indexes on `orders.razorpay_payment_id` / `razorpay_order_id`;
   - `orders_status_chk` (NOT VALID).
2. `supabase/shipping-v2.sql`
   - nullable `shipments` columns (provider IDs, courier, tracking URL, stage, claim and cancel timestamps, `last_error`, `pickup_scheduled_at`);
   - `shipment_events.provider` / `status_code` with provider-scoped de-duplication;
   - `order_items.sku` / `hsn`;
   - `courier_webhook_log`;
   - indexes.

**Verified locally** with `scripts/check-migrations.mjs` (32/32 checks). It uses real PostgreSQL 16 (PGlite), the repo's base schema files and legacy-style rows:

- both migrations run, and run **again** with no error (repeatable);
- existing rows are untouched;
- existing events are backfilled as `provider='delhivery'`;
- no rows are added or removed;
- unique and check constraints reject duplicates and invalid values;
- the provider-scoped de-duplication works;
- the claim predicate behaves correctly, including with a NULL stage;
- **`orders_status_chk` (NOT VALID) does block updates to a pre-existing row whose status is outside the allowed list.** Run `select status, count(*) from orders group by 1` before applying; every status must be one of `pending`, `paid`, `cod_pending`, `cancelled`, `refunded`.

**Not verified:**

- Supabase's PostgREST layer: parsing of the quoted `.or()` value. The exact request is asserted, but no PostgREST was available — Docker Desktop didn't start.
- The real production schema: which earlier migrations are applied.

---

## 5. Environment variables

Names only; values go in Vercel, never in Git.

| Variable | Default | Required when | Notes |
|---|---|---|---|
| `CUSTOMER_AUTH_MODE` | `soft` | always (has default) | `off` / `soft` / `enforce` — see §6 |
| `CUSTOMER_SESSION_SECRET` | — | `soft` (else sessions are off), **`enforce` (startup fails in production without it)** | 32+ random characters |
| `CUSTOMER_SESSION_TTL_DAYS` | `30` | — | |
| `RAZORPAY_WEBHOOK_SECRET` | — | Razorpay webhook | Without it, every webhook call is rejected |
| `PAYMENTS_ALLOW_DEMO_CHECKOUT` | `false` | — | Startup fails if `true` in production |
| `OTP_MOCK` | (`true`) | — | **Ignored in production** (test mode never on) |
| `SHIPPING_PROVIDER_DEFAULT` | unset → `LAUNCH_DEFAULT_SHIPPING_PROVIDER` (`delhivery` at launch; target `shiprocket`) | — | Courier for new shipments |
| `SHIPPING_DEFAULT_PACKAGE_CM` | `32x26x6` | — | **Confirm the real box** |
| `SHIPPING_FALLBACK_ITEM_WEIGHT_G` | `650` | — | Existing behaviour |
| `SHIPPING_FALLBACK_EMAIL` | — | Shiprocket | Billing email when the shopper gave none |
| `SHIPROCKET_MODE` | `off` | — | `off` / `mock` / `live` |
| `SHIPROCKET_LIVE_BOOKING_ENABLED` | `false` | live writes | Second switch |
| `SHIPROCKET_PICKUP_ENABLED` | `false` | — | Automatic pickup on booking |
| `SHIPROCKET_API_URL` | `https://apiv2.shiprocket.in` | — | |
| `SHIPROCKET_API_EMAIL`, `SHIPROCKET_API_PASSWORD` | — | `live` | API user, not the panel login |
| `SHIPROCKET_PICKUP_LOCATION`, `SHIPROCKET_PICKUP_PINCODE` | — | `live` | Must match the panel |
| `SHIPROCKET_WEBHOOK_TOKEN` | — | tracking webhook | Sent by Shiprocket as `x-api-key` |
| `SHIPROCKET_CHANNEL_ID`, `SHIPROCKET_COURIER_POLICY`, `SHIPROCKET_COURIER_ID` | —, `recommended`, — | — | |
| `SHIPROCKET_TRACKING_URL_TEMPLATE`, `DELHIVERY_TRACKING_URL_TEMPLATE` | see `env.ts` | — | Unverified URLs |
| Existing: `DELHIVERY_*`, `CRON_SECRET`, `RAZORPAY_KEY_ID/SECRET` (now trimmed) | | | Unchanged |

---

## 6. Deployment (staged; every step needs approval)

**Prerequisites:**

- Repositories private.
- Exposed credentials rotated (the review found `ADMIN_KEY` still live).
- Pre-check queries run.

1. **Run migrations:** `payments-hardening.sql`, then `shipping-v2.sql`.
2. **Deploy the backend** with:
   - `CUSTOMER_AUTH_MODE=soft`;
   - `CUSTOMER_SESSION_SECRET` set;
   - `SHIPROCKET_MODE=off`;
   - `SHIPPING_PROVIDER_DEFAULT=delhivery`.

   The current frontend keeps working (tested). Smoke test: a COD order books with Delhivery.
3. **Deploy the frontend** (`feat/customer-session-auth`). It sends sessions and sends contact details when payment starts.
4. **Configure the Razorpay webhook** → `/api/webhooks/razorpay`, set `RAZORPAY_WEBHOOK_SECRET`. One approved ₹1 live payment, refunded afterwards.
5. **Enforce:** after the session TTL, or once you accept that some shoppers must sign in again, set `CUSTOMER_AUTH_MODE=enforce`.
6. **Shiprocket readiness:**
   - account set-up;
   - `SHIPROCKET_MODE=live` with booking **off**;
   - read-only serviceability check.
7. **Live booking** — **explicit approval only**:
   - `SHIPROCKET_LIVE_BOOKING_ENABLED=true`;
   - pilot orders with `{"provider":"shiprocket"}`;
   - pickup through the admin API, or `SHIPROCKET_PICKUP_ENABLED=true`.

**Rollback:** each switch reverts on its own (`CUSTOMER_AUTH_MODE`, `SHIPROCKET_*`, `SHIPPING_PROVIDER_DEFAULT`). Existing shipments always keep their courier. The migrations are additive.

---

## 7. Tests

**Run:**

```bash
npm test
```

```bash
npm run typecheck:test
```

```bash
npm i --no-save @electric-sql/pglite@0.2.17 && node scripts/check-migrations.mjs
```

- **97 tests** across 14 files (plus the 32 database checks).
- Everything is mocked: an in-memory database (plus a real-supabase-js request test), network blocked except loopback, and stubbed Razorpay, Delhivery and Shiprocket.
- **No real orders, payments, shipments, AWBs or pickups were created.**
