# Billing and payments (Razorpay and Stripe)

Use this when setting up payments, before switching charging on, for refunds, or when a payment or provider webhook looks wrong.

## How it works

- Everything is behind the admin switches **Subscription plans**, **Seller credits** and **Paid featured seller listings** (Platform admin > Platform settings). All are off at launch. While all three are off, `/v1/billing/*` answers 404 and the Billing page is hidden. Admin > Billing stays available so plans can be prepared in advance.
- **Provider per currency:** INR goes to Razorpay (`PAYMENTS_PROVIDER_INR`), every other currency to Stripe (`PAYMENTS_PROVIDER`). An admin can pin an organization to a provider or billing currency (`PUT /v1/admin/billing/organizations/:id/provider`). An organization's billing currency defaults to `DEFAULT_CURRENCY` (INR).
- **Prices** are stored before tax, in integer minor units (paise, cents). The server adds GST and computes every amount. The browser only says what to buy.
- **GST:** charged only on INR sales and only when `BILLING_SELLER_GSTIN` is set. The rate is `BILLING_GST_RATE_BPS` (1800 = 18%). If the buyer is in the seller's state (from the buyer's GSTIN, or the state code in their billing details), the invoice shows CGST + SGST. Otherwise it shows IGST. If the buyer has no state on record, the seller's state is used (IGST Act s.12(2)(b)). Non-INR sales are invoiced as exports without IGST (this assumes an LUT is filed).
- **Invoices:** one tax invoice for each paid payment, numbered `VH/26-27/00001` (gapless, per Indian financial year, at most 16 characters). Each processed refund gets a credit note numbered `VHC/26-27/00001`. Both are printable HTML pages. "Print / Save as PDF" in the browser gives the PDF.
- **Credits:** an append-only ledger plus a cached balance. A database CHECK and a row lock make a negative balance impossible. While **Seller credits** is on, each new offer costs `credits_per_offer` credits (admin setting, default 1, 0 = free). If the balance is too low, the offer is refused with `402 INSUFFICIENT_CREDITS`.
- **Plans:** `features.monthlyCredits` is added on every paid charge (only while credits are on). `features.maxOffersPerMonth` limits offers while subscriptions are on. An active plan with the code `free` applies to organizations that have no subscription.
- **Featured listings:** a paid period puts the seller first in the agency supplier directory (only while the switch is on). Buying again extends the current period.
- **Webhooks** are verified on the raw body and stored once per provider event id (`billing_webhook_events`). Each event triggers a re-read of the live object from the provider, so duplicates, retries and out-of-order delivery give the same result. Webhooks answer 404 until that provider's webhook secret is set. After that, they are processed even if a switch is turned off later.

## Environment variables

All of these are optional while the monetization switches are off: the app boots and runs without them.

| Variable | Required when | Default / format |
| --- | --- | --- |
| `PAYMENTS_PROVIDER_INR` | - | `razorpay` (or `stripe`) |
| `PAYMENTS_PROVIDER` | - | `stripe` (or `razorpay`), used for non-INR |
| `RAZORPAY_KEY_ID` | Razorpay used | `rzp_test_...` / `rzp_live_...` |
| `RAZORPAY_KEY_SECRET` | Razorpay used | secret, never logged |
| `RAZORPAY_WEBHOOK_SECRET` | Razorpay used | the secret you typed in the Dashboard webhook |
| `STRIPE_SECRET_KEY` | Stripe used | `sk_...` or restricted `rk_...` |
| `STRIPE_WEBHOOK_SECRET` | Stripe used | `whsec_...` |
| `STRIPE_PUBLISHABLE_KEY` | optional | `pk_...` (Checkout is a redirect, so it is not needed today) |
| `STRIPE_API_VERSION` | - | `2026-12-16.endive` |
| `STRIPE_WEBHOOK_TOLERANCE_SECONDS` | - | `300` (30-900) |
| `BILLING_APP_URL` | a switch is on (or `APP_BASE_URL`) | HTTPS URL of the web app |
| `BILLING_SELLER_NAME` | a switch is on (or `LEGAL_ENTITY_NAME`) | legal name on invoices |
| `BILLING_SELLER_ADDRESS` | a switch is on | registered address |
| `BILLING_SELLER_GSTIN` | to charge GST | 15-character GSTIN |
| `BILLING_SELLER_STATE_CODE` | with GSTIN | 2-digit GST state code, e.g. `27` |
| `BILLING_SELLER_PAN` | optional | `ABCDE1234F` |
| `BILLING_SELLER_EMAIL` | optional | billing contact on invoices |
| `BILLING_GST_RATE_BPS` | - | `1800` (18%) |
| `BILLING_SAC_CODE` | - | `998439` (confirm with your CA) |
| `BILLING_INVOICE_PREFIX` | - | `VH` (1-3 capital letters) |

Webhook URLs: `https://<api-host>/v1/billing/webhooks/razorpay` and `https://<api-host>/v1/billing/webhooks/stripe`.

## Razorpay setup (INR)

1. In the Razorpay Dashboard, use **Test mode** first. Under Account & Settings > API Keys, generate a key. Set `RAZORPAY_KEY_ID` (`rzp_test_...`) and `RAZORPAY_KEY_SECRET`.
2. Under Account & Settings > Webhooks, add `https://<api-host>/v1/billing/webhooks/razorpay`. Choose a webhook secret and set the same value in `RAZORPAY_WEBHOOK_SECRET`. Subscribe to these events:
   - `payment.captured`, `payment.failed`, `order.paid`
   - `subscription.authenticated`, `subscription.activated`, `subscription.charged`, `subscription.pending`, `subscription.halted`, `subscription.cancelled`, `subscription.completed`, `subscription.paused`, `subscription.resumed`, `subscription.updated`
   - `refund.created`, `refund.processed`, `refund.failed`
3. Turn on **payment auto-capture** (Account & Settings > Payment capture). The server also captures an `authorized` payment for the exact order amount when it confirms the payment.
4. Turn on **Subscriptions** for the account if you sell plans. Razorpay plans are created automatically on first checkout, or ahead of time with `npm run billing:sync-plans`. A Razorpay plan's amount includes GST, and Razorpay plans cannot be edited. If you change a price or the GST rate, a new Razorpay plan is created and existing subscribers keep their old price.
5. The frontend loads `https://checkout.razorpay.com/v1/checkout.js` only on the Billing page, when someone pays. The CSP in `VoyageHub_front/public/_headers` and `vite.config.js` allows `checkout.razorpay.com`, plus `api.razorpay.com` and `lumberjack.razorpay.com` for frames and connections. If Checkout is blocked, compare these with Razorpay's current CSP guidance.
6. Test payments use Razorpay's test cards and UPI IDs (see Razorpay's test-mode documentation). Check that the payment shows as Paid in Billing and that an invoice appears.

Razorpay limits: a scheduled cancellation cannot be undone, so **Keep my plan** only works on Stripe (Razorpay answers `409 RESUME_UNSUPPORTED`). A plan change on Razorpay takes effect at the end of the current cycle.

## Stripe setup (other currencies)

1. In the Stripe Dashboard, use a **sandbox** or test mode. Under Developers > API keys, set `STRIPE_SECRET_KEY` (`sk_test_...`). Prefer a restricted key with write access to Customers, Checkout Sessions, Prices, Products, Subscriptions, Refunds and Billing portal, and read access to Invoices.
2. Under Workbench > Webhooks, create an event destination for **Your account** with the **Snapshot** payload, set to the API version in `STRIPE_API_VERSION` (default `2026-12-16.endive`, the version pinned by `stripe@23.4.0`). Use the URL `https://<api-host>/v1/billing/webhooks/stripe` and copy the `whsec_...` secret into `STRIPE_WEBHOOK_SECRET`. Subscribe to these events:
   - `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`, `checkout.session.expired`
   - `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`, `customer.subscription.paused`, `customer.subscription.resumed`
   - `invoice.paid`, `invoice.payment_failed`
   - `refund.created`, `refund.updated`, `refund.failed`
3. For local testing, run `stripe listen --forward-to localhost:4000/v1/billing/webhooks/stripe` and use the signing secret it prints. Signatures older than `STRIPE_WEBHOOK_TOLERANCE_SECONDS` (300) are rejected.
4. Configure the **Customer portal** (Settings > Billing > Customer portal). The Billing page uses it for "Payment method".
5. Set `BILLING_APP_URL` (or `APP_BASE_URL`). Checkout returns to `<app>/workspace?billing=success&reference=<id>`, and the page then confirms the payment with the server.
6. Every Stripe create call sends an `Idempotency-Key` derived from our own record id (`checkout:<paymentId>`, `refund:<refundId>`, and so on).

## Go-live checklist

1. Live keys and live webhook secrets are set for each provider in use. Use test keys only in staging.
2. `BILLING_SELLER_NAME` (or `LEGAL_ENTITY_NAME`), `BILLING_SELLER_ADDRESS`, `BILLING_SELLER_GSTIN` and `BILLING_SELLER_STATE_CODE` match the GST registration. Have your CA confirm `BILLING_SAC_CODE` (default 998439), the GST rate, whether you need an LUT for export invoices, and whether e-invoicing (IRN) applies at your turnover. IRN is not built.
3. `BILLING_APP_URL` uses HTTPS.
4. Admin > Billing shows "Billing is configured" (`GET /v1/admin/billing/readiness`).
5. `npm run billing:sync-plans` succeeds and lists every plan and currency.
6. In test mode, buy a credit pack and a plan with each provider. Then:
   - Refund one payment from Admin > Billing.
   - Confirm the invoice, the credit note, the credit balance and the webhook log (all `processed`).
7. Only then turn on the switches in Platform settings. In production the server refuses (`409 BILLING_NOT_READY`) while anything above is missing. It also refuses to start if a switch is on and billing is not configured.
8. Note the change in the ops log. Every switch, plan and catalog change, credit grant, refund and webhook replay is in the admin audit log (source **billing**).

## Operations

- **A payment shows "Started" but the customer paid:** open Admin > Billing > Provider webhooks, filter **Failed**, fix the cause and click **Replay**. Replays are safe: fulfilment happens once per payment (row lock plus `fulfilled_at`), and invoices and credits are keyed by payment id.
- **`PAYMENT_MISMATCH`:** the provider reported a different amount, currency or order than we created. Nothing was delivered. Check the payment in the provider dashboard and refund it there or here.
- **Refunds:** Admin > Billing > Payments > Refund. The amount is reserved first, so two admins cannot refund the same money twice. Credits from a credit pack are reversed pro rata (never below zero). A full refund of a featured listing ends it. The credit note is issued once the provider reports the refund as processed. Refunds made in a provider dashboard are picked up from the refund webhooks.
- **Rotating a webhook secret:** set the new secret, and keep the old one until in-flight retries have drained. Retries signed with the old secret fail with 400 during the switch, and the provider retries them. Both providers keep retrying for days.
- Secrets are never logged or returned by the API. Provider errors are logged only with status and error code.

## Not verified against a live account

The integration was built from the official API references and SDK typings (razorpay@2.9.9, stripe@23.4.0), and tested only against mocked providers. Check these in test mode before go-live:

- Razorpay: the exact `subscriptions.update({ plan_id, schedule_change_at: 'cycle_end' })` behaviour, `subscriptions.resume` for paused subscriptions, and the refund webhook payloads (`refund.*`).
- Stripe: proration on a plan change, the invoice `payments` expansion used to find the PaymentIntent for renewal refunds, and the Customer portal configuration.
- The CSP entries needed by Razorpay Checkout.
