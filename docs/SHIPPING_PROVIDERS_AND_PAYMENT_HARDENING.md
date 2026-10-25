# Shipping providers (Delhivery + Shiprocket) and payment hardening

**Branch:** `feat/shiprocket-provider`, based on `origin/main` `c778ddf`, the production backend. Frontend companion branch: `feat/customer-session-auth`, based on frontend `main` `9a801d0`.

**Status:** implemented and tested locally against an in-memory database and mocked couriers and payments.

- **Not deployed.** No production data, credentials, webhooks or Git history were touched.
- **Shiprocket live booking is disabled by default.** It needs two separate switches (below).

---

## 1. What changed and why

### 1.1 Security and payment fixes

These are **prerequisites for live shipping**.

| Problem (production `main`) | Fix |
|---|---|
| `POST /orders` without `paymentMethod`, or with `"online"`, created a **paid** order with no payment, then auto-shipped it as Prepaid | `paymentMethod` has no default; `"online"` is refused (400) unless `PAYMENTS_ALLOW_DEMO_CHECKOUT=true`. Startup **exits** if that is set in production. |
| Verify trusted the **browser's `items`** and never compared the amount charged | `POST /payments/razorpay/order` stores a **payment intent** (`payment_intents`): the server-priced cart and the exact amount. Verify ignores the browser's items and builds the order from the intent. |
| A valid signature was enough to mark an order paid (no capture check) | `confirmRazorpayPayment` **fetches the payment from Razorpay**. It must be `captured`, belong to this Razorpay order, and match the stored amount and currency exactly. |
| Replayed verify requests created **duplicate orders and shipments** | The intent is claimed with a conditional update, and `orders.razorpay_payment_id` / `razorpay_order_id` are **unique**. Replays return the same order (`idempotent: true`). A second captured payment on an already-paid order is recorded in `extra_payment_ids` for a refund decision. |
| Captured payment + lost browser callback = **money taken, no order** | `POST /api/webhooks/razorpay` (HMAC over the raw body, `RAZORPAY_WEBHOOK_SECRET`) and a **reconciliation** pass (`reconcilePendingPayments`, run by the cron and the admin drain) confirm captured payments. |
| Trailing whitespace in `RAZORPAY_KEY_SECRET` broke signatures | Razorpay credentials are trimmed (`env.ts`). This is the staging fix `6a3b543`, brought over in a minimal form. |
| `GET /orders?phone=` returned **any customer's orders** (personal data); cancelling needed only the phone | **Signed customer sessions** (HMAC, `CUSTOMER_SESSION_SECRET`) are issued at OTP verification. `requireCustomer` protects orders, returns, addresses, profile and checkout, and **replaces** any phone in the request with the session's phone. Looking up another customer's order by ID returns 404. |
| Courier booking could start for an unverified "paid" order | The **payment gate** in `createShipmentForOrder`: ship only `cod_pending`, or `paid` **with** `razorpay_payment_id`. |

### 1.2 Shipping

**Provider layer**

- `lib/shipping/provider.ts` (v2 interface) and `lib/shipping/registry.ts`.
- **Each shipment keeps its courier.** `shipments.provider` decides where tracking, cancellation and webhooks go. `SHIPPING_PROVIDER_DEFAULT` only affects *new* shipments. An admin may move a row that never reached any courier.

**Delhivery: unchanged behaviour**

- Same create payload (the test asserts the exact field set). Dimensions are still not sent.
- Same webhook path and token.
- Same cancellation rules: moved verbatim into `classifyDelhiveryCancel`, with a test confirming parity.
- New:
  - a best-effort "existing booking" lookup before *re-trying* a failed attempt; any doubt falls back to today's behaviour;
  - `tracking_url` / `courier_name` are recorded.

**Shiprocket** (`lib/shipping/providers/shiprocket/`)

- **Booking order:**
  1. serviceability and courier choice, *before* anything is created;
  2. create the adhoc order;
  3. assign the AWB;
  4. pickup and label (best-effort).
- **SKU:**
  - `order_items.sku` is snapshotted at checkout;
  - otherwise the product's own SKU;
  - otherwise `<handle>-<size>`.
- **Package:**
  - weight = Σ unit weight, falling back to 650 g per unit;
  - dimensions are stacked when every product has them, otherwise the default box `SHIPPING_DEFAULT_PACKAGE_CM` (32×26×6).
- **Courier policy:** `SHIPROCKET_COURIER_POLICY` = recommended | cheapest | fastest | fixed. COD-incapable couriers are excluded for COD orders.
- **Token:** login, then a cached JWT (renewed after 9 days, re-login on 401).
- **Timeouts:** 20 s per call.
- **Mock:** an in-process fake follows the documented response shapes (`SHIPROCKET_MODE=mock`).

**Idempotency** (`services/shipping/createShipment.ts`)

1. A shipment row is created before any courier call (unique per order).
2. **Claim:** `stage='booking'` with a 5-minute stale window. Concurrent attempts get a retryable "in progress".
3. After an earlier attempt, `findExisting(orderId)` asks the courier. A booking whose reply was lost is **adopted**, not duplicated. Partial progress (Shiprocket order/shipment IDs) is **resumed**.
4. **Cancellation race:**
   - A cancel that arrives while booking is in flight marks the row `cancel_requested_at`.
   - When the courier replies, the order is re-read. If it's cancelled, the courier booking is **cancelled immediately**.
   - `fulfillment_status` is only ever moved to `Manifested` from a pre-manifest state.

**Webhooks**

- Shiprocket: `POST /api/webhooks/courier/ship-events`. The path avoids "sr", "kr", "shiprocket" and "kartrocket", which Shiprocket refuses.
  - `x-api-key` checked in constant time.
  - **Final statuses** (Delivered, RTO Delivered, Cancelled) are applied only after Shiprocket's tracking API confirms them. An unconfirmed one is logged, not recorded, so the genuine event isn't later treated as a duplicate.
  - Events are de-duplicated per (provider, AWB, status, time).
  - `applyScan` uses compare-and-set, so concurrent webhooks can't regress status.
- **Poll:** `pollActiveShipments` re-tracks active Shiprocket shipments (cron and drain). Delhivery is not polled, as before.

**Shiprocket status map**

- Official codes mapped to the existing ranks.
- Lost, Damaged and Untraceable are recorded **without** auto-cancelling. This is deliberately different from Delhivery's `LOST → Cancelled`.

---

## 2. Changed files

**Backend — modified**

| File | Change |
|---|---|
| `package.json` | `test` and `typecheck:test` scripts (no new dependencies) |
| `src/app.ts` | Keeps the raw request body for webhook signatures |
| `src/config/env.ts` | New settings (§5); credentials trimmed; startup guards |
| `src/lib/supabase.ts` | Test-only client swap (refuses outside `NODE_ENV=test`) |
| `src/lib/pricing.ts` | SKU snapshot on order lines (optional column); payment references written in the order insert; duplicate payment → 409 |
| `src/lib/razorpay.ts` | `fetchRazorpayPayment`, `fetchRazorpayOrderPayments`, `verifyRazorpayWebhookSignature` |
| `src/lib/shipping/provider.ts` | Provider interface v2 |
| `src/lib/shipping/providers/delhivery/index.ts` | Adapter for v2 (`cancelBooking`, `findExisting`, `trackingUrl`); payload unchanged |
| `src/lib/shipping/stopShipments.ts` | Provider-aware; handles in-flight bookings |
| `src/services/shipping/createShipment.ts` | Payment gate, claim, resume, race guard, provider choice |
| `src/services/shipping/applyScan.ts` | Provider-scoped matching and de-duplication, compare-and-set |
| `src/controllers/payments.controller.ts` | Intents, verified confirmation, Razorpay webhook |
| `src/controllers/orders.controller.ts` | COD-only creation; ownership check on `GET /orders/:id` |
| `src/controllers/returns.controller.ts` | Ownership check |
| `src/controllers/auth.controller.ts` | Signed sessions; `/auth/me` accepts them |
| `src/controllers/shipping.controller.ts` | Provider-aware tracking, `provider` option, serviceability endpoint |
| `src/controllers/webhooks.controller.ts` | Shiprocket webhook (Delhivery handler unchanged apart from the provider tag) |
| `src/controllers/jobs.controller.ts` | Cron also reconciles payments and polls Shiprocket |
| `src/routes/index.ts` | `requireCustomer` on customer routes; new webhook and serviceability routes |
| `src/validators/schemas.ts` | `paymentMethod` required; contact on the payment order; verify `items` optional and ignored |

**Backend — new**

| Area | Files |
|---|---|
| Shared | `src/lib/customerSession.ts`, `src/middleware/customerAuth.ts`, `src/lib/dbCompat.ts` |
| Shipping | `src/lib/shipping/registry.ts`, `src/lib/shipping/package.ts`, `src/lib/shipping/providers/shiprocket/{index,transport,mock,status-map}.ts`, `src/services/shipping/poll.ts` |
| Payments | `src/services/payments/razorpayPayments.ts` |
| Migrations | `supabase/payments-hardening.sql`, `supabase/shipping-v2.sql` |
| Tests | `test/*.test.ts`, `test/helpers/*`, `tsconfig.test.json` |

**Frontend (`feat/customer-session-auth`)**

- `src/services/api.ts`: sends `Authorization: Bearer <session>`; on 401, clears the session and signals the auth context.
- `src/lib/auth/auth-context.tsx`: signs out on that signal.
- `src/services/payments.ts` and `src/app/checkout/payment/page.tsx`: send contact and address when the payment starts.

---

## 3. Database migrations

Both are additive and idempotent. Run them in the Supabase SQL editor **in this order**, **before** deploying the backend.

1. **`supabase/payments-hardening.sql`**
   - Adds the `payment_intents` table.
   - Adds unique partial indexes on `orders.razorpay_payment_id` and `razorpay_order_id`.
   - Adds a `NOT VALID` status check.
   - The **pre-check queries** at the top of the file must return no rows first.
2. **`supabase/shipping-v2.sql`**
   - Adds nullable columns to `shipments`.
   - Adds `provider` and `status_code` to `shipment_events`, plus a provider-scoped de-duplication index.
   - Adds `order_items.sku` / `hsn`.
   - Adds the `courier_webhook_log` table.

**If they aren't applied:**

| Area | Behaviour |
|---|---|
| Delhivery | Keeps working (tested) |
| Shiprocket booking | Refuses to start |
| Online payment | **Fails closed** (503); COD still works |

---

## 4. Tests

Run with `npm test`; type-check with `npm run typecheck:test`.

- **Result:** 56 tests, all passing.
- **No real systems touched:** every test runs against an in-memory database. Network access is blocked except loopback, and Razorpay, Delhivery and Shiprocket are stubs.

| File | Covers |
|---|---|
| `delhivery.test.ts` | Unchanged Delhivery payload; works without the v2 migration; existing shipment webhooks (token, de-duplication, out-of-order); cancel; in-transit refusal; job retry no-op; session-bound order phone |
| `shiprocket.test.ts` | COD booking end to end (SKU, weight, box, IDs, tracking URL, label); verified prepaid; unverified "paid" refused; unserviceable pincode before any order; concurrent duplicates → one order; resume after AWB failure; adopt after lost create reply; **cancellation race**; cancel routing; cancel after pickup → 409; webhook auth, retries, out-of-order; final-status confirmation; Delhivery/Shiprocket AWB isolation; serviceability; courier policies |
| `payments.test.ts` | Forged paid orders (T1/T2); COD (T3); missing/invalid payment details (T4/T5/T6); verified happy path with forged items ignored; duplicate and concurrent verify (T10); amount mismatch (T8); not captured (T7); second payment flagged; webhook bad signature (T12); webhook before verify and replays (T11/T13); payment.failed (T14); reconciliation (T15); intents table missing → fail closed |
| `customer-auth.test.ts` | 401 without a session; only own orders; another customer's order → 404; cancel/return of another's order refused; tampered, expired and legacy tokens rejected; OTP issues a verifiable session |
| `rollback.test.ts` | Default switched back → existing Shiprocket shipments still route to Shiprocket; Delhivery shipments unaffected by a Shiprocket default; provider choice rules |
| `live-gate.test.ts` | `SHIPROCKET_MODE=live` without `SHIPROCKET_LIVE_BOOKING_ENABLED` → no booking and no network call; cancel refused |
| `units.test.ts` | SKU, package, status map, IST timestamps, Delhivery cancel parity, payment acceptance rules |

---

## 5. Configuration

Names only. Set values in Vercel, never in Git.

| Variable | Default | Notes |
|---|---|---|
| `CUSTOMER_SESSION_SECRET` | — | **Required.** 32+ random bytes. Rotating it signs everyone out. |
| `CUSTOMER_AUTH_REQUIRED` | `true` | Set `false` only during the frontend rollout (§7) |
| `RAZORPAY_WEBHOOK_SECRET` | — | Razorpay Dashboard → Webhooks. Different from the key secret. |
| `PAYMENTS_ALLOW_DEMO_CHECKOUT` | `false` | Local demos only; startup exits if `true` in production |
| `SHIPPING_PROVIDER_DEFAULT` | `delhivery` | Courier for new shipments |
| `SHIPPING_DEFAULT_PACKAGE_CM` | `32x26x6` | **Confirm the real box** |
| `SHIPPING_FALLBACK_ITEM_WEIGHT_G` | `650` | Unchanged behaviour |
| `SHIPPING_FALLBACK_EMAIL` | — | Shiprocket requires a billing email |
| `SHIPROCKET_MODE` | `off` | `off` / `mock` / `live` |
| `SHIPROCKET_LIVE_BOOKING_ENABLED` | `false` | Second switch for real bookings and cancellations |
| `SHIPROCKET_API_EMAIL` / `SHIPROCKET_API_PASSWORD` | — | API user, not the panel login |
| `SHIPROCKET_PICKUP_LOCATION` / `SHIPROCKET_PICKUP_PINCODE` | — | Must match the panel |
| `SHIPROCKET_WEBHOOK_TOKEN` | — | Sent by Shiprocket as `x-api-key` |
| `SHIPROCKET_CHANNEL_ID` | — | Optional |
| `SHIPROCKET_COURIER_POLICY` / `SHIPROCKET_COURIER_ID` | `recommended` / — | |
| `SHIPROCKET_TRACKING_URL_TEMPLATE` / `DELHIVERY_TRACKING_URL_TEMPLATE` | see `env.ts` | Unverified URLs; confirm |

---

## 6. Unresolved assumptions

None of these are verified.

1. Shiprocket's exact reply to a **reused `order_id`** (mock: 422 "already exists"), and whether `order_id` uniqueness is per channel or per account. **Our UUID order IDs contain letters, which the docs advise against.** Confirm with Shiprocket, or add a numeric order number.
2. Shiprocket's **unserviceable** response shape, and the AWB-assignment error when the **wallet balance is low**. Both are treated as retryable.
3. Shiprocket **webhook** retry policy, ordering and IP ranges; no signature is documented, hence the final-status re-confirmation.
4. Whether cancelling before AWB / before pickup is **free**.
5. The **public tracking URL** formats for Shiprocket and Delhivery.
6. Delhivery `ref_ids` lookup: field names unverified. Only an exact `ReferenceNo` match is acted on; anything else falls back to today's behaviour.
7. Whether **`payments.sql`** is applied in production. It's required, since payment references are now written with the order.
8. The **default box** 32×26×6 cm and the 650 g fallback weight; real values should be measured.
9. **COD collectible amount** on Shiprocket = `sub_total` (payable after discount).
10. The Razorpay account uses **auto-capture** (`payment_capture: 1`, existing). Authorized-only payments are left for the webhook or reconciliation.

---

## 7. Deployment steps

**Nothing below has been done. Each step needs approval.**

1. **Prerequisites** (Phase 1 security plan):
   - rotate the exposed credentials;
   - make the repositories private;
   - reconcile the captured payments that have no order.

   Do **not** add new secrets until rotation is done.
2. **Review and merge** both branches through pull requests, not direct pushes to `main`.
3. **Database:**
   - run the pre-check queries;
   - run `payments-hardening.sql`, then `shipping-v2.sql`;
   - verify with `information_schema`.
4. **Backend environment:**
   - set `CUSTOMER_SESSION_SECRET`;
   - set `CUSTOMER_AUTH_REQUIRED=false` for the first deploy;
   - set `RAZORPAY_WEBHOOK_SECRET`;
   - set `SHIPPING_FALLBACK_EMAIL`;
   - keep `SHIPPING_PROVIDER_DEFAULT=delhivery` and `SHIPROCKET_MODE=off`.
5. **Deploy the backend.** Production behaviour stays the same except:
   - online orders now need a verified payment;
   - COD is unchanged;
   - Delhivery is unchanged.

   Smoke test:
   - a COD order books with Delhivery;
   - a ₹1 Razorpay test payment confirms exactly once (refund it afterwards, with approval).
6. **Configure the Razorpay webhook**: events `payment.captured`, `order.paid`, `payment.failed` → `/api/webhooks/razorpay`.
7. **Deploy the frontend** (`feat/customer-session-auth`). It sends the session token.
8. **Turn on enforcement:** set `CUSTOMER_AUTH_REQUIRED=true` and redeploy the backend. Existing shoppers sign in once more.
   - Verify `GET /api/orders?phone=…` without a token returns 401.
9. **Shiprocket readiness**, in this order:
   - set the account-side settings (KYC, pickup address, API user, wallet, webhook to `/api/webhooks/courier/ship-events` with a token);
   - set `SHIPROCKET_MODE=live` with booking still **disabled**;
   - check read-only: `GET /api/admin/shipping/serviceability?pincode=…&provider=shiprocket`.
10. **Live booking.** Only after the security and payment acceptance criteria pass, **and with your explicit approval**:
    - set `SHIPROCKET_LIVE_BOOKING_ENABLED=true`;
    - book a few pilot orders with `POST /api/admin/orders/:id/shipment {"provider":"shiprocket"}`.

    Then set `SHIPPING_PROVIDER_DEFAULT=shiprocket`.

**Rollback**

| What | How |
|---|---|
| Shipping | Set `SHIPPING_PROVIDER_DEFAULT=delhivery`. Existing Shiprocket shipments stay with Shiprocket (tested). |
| Live booking | Set `SHIPROCKET_LIVE_BOOKING_ENABLED=false`. |
| Customer auth | Set `CUSTOMER_AUTH_REQUIRED=false`. |
| Code | Redeploy the previous Vercel build. The migrations are additive and stay. |
