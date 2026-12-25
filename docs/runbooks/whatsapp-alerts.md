# WhatsApp alerts

Users can opt in to WhatsApp alerts under Notifications. They add a mobile number, agree to receive alerts, enter a 6-digit code sent over WhatsApp, and then pick which alert types they want. Email and in-app settings are separate and do not change.

Alerts contain only the alert type (for example "New offer received") and a link to `APP_BASE_URL/workspace`. They never include guest names, contact details, prices or organization names.

## Choose a provider

| `WHATSAPP_PROVIDER` | What it is | Use for |
|---|---|---|
| `disabled` (default) | No WhatsApp messages. The settings page says alerts are not available. | Any environment without WhatsApp |
| `console` | Prints messages, including verification codes, to the API log. Startup is refused when `NODE_ENV=production`. | Local development |
| `meta` | Official Meta WhatsApp Business Cloud API (Graph API). Uses pre-approved message templates. | **Production (recommended)** |
| `wasender` | WasenderAPI (wasenderapi.com). Sends plain text through a linked WhatsApp session. | Pilots and testing only |

**Use Meta in production.** WasenderAPI is an unofficial gateway: it drives a normal WhatsApp account rather than the WhatsApp Business Platform. That breaks WhatsApp's Terms of Service, and WhatsApp can ban the sending number at any time, especially after bulk or automated sending. Meta's Cloud API is the official route. It has opt-in, template and quality rules, but numbers are not banned just for sending automated messages.

Startup fails if the chosen provider is missing required settings. Admin > Operations shows the provider, whether its settings are complete, whether the status webhook is configured, the queue depth, failures and the last error code.

## Environment variables

| Variable | Provider | Required | Default | Purpose |
|---|---|---|---|---|
| `WHATSAPP_PROVIDER` | all | no | `disabled` | `disabled`, `console` (dev only), `wasender` or `meta` |
| `APP_BASE_URL` | all | already required in production | `http://localhost:5180` | Base of the link in alerts (`/workspace`) |
| `META_WHATSAPP_TOKEN` | meta | yes | | System-user access token (secret) |
| `META_WHATSAPP_PHONE_NUMBER_ID` | meta | yes | | Phone number ID from WhatsApp Manager (digits) |
| `META_WHATSAPP_VERIFICATION_TEMPLATE` | meta | yes | | Approved AUTHENTICATION template name |
| `META_APP_SECRET` | meta | production | | Verifies `X-Hub-Signature-256` (secret) |
| `META_WEBHOOK_VERIFY_TOKEN` | meta | production | | Answers Meta's webhook subscription check (secret) |
| `META_WHATSAPP_ALERT_TEMPLATE` | meta | no | `voyagehub_alert` | Approved UTILITY template used for every alert type |
| `META_WHATSAPP_TEMPLATE_MAP` | meta | no | | JSON: per-type template overrides |
| `META_WHATSAPP_TEMPLATE_LANGUAGE` | meta | no | `en` | Template language code (must match the approved language) |
| `META_WHATSAPP_VERIFICATION_BUTTON` | meta | no | `true` | Send the code in the copy-code button too |
| `META_GRAPH_API_VERSION` | meta | no | `v23.0` | Graph API version |
| `META_GRAPH_API_BASE_URL` | meta | no | `https://graph.facebook.com` | Override only for testing |
| `WASENDER_API_KEY` | wasender | yes | | Session API key (secret) |
| `WASENDER_WEBHOOK_SECRET` | wasender | production | | Compared with `X-Webhook-Signature` (secret) |
| `WASENDER_API_BASE_URL` | wasender | no | `https://www.wasenderapi.com` | Override only for testing |
| `WHATSAPP_MAX_PER_MINUTE` | wasender, meta | no | 10 (wasender), 600 (meta) | Send rate limit |
| `WHATSAPP_MAX_ATTEMPTS` | all | no | 6 | Attempts before dead letter |
| `WHATSAPP_RETRY_BASE_SECONDS` | all | no | 30 | First retry delay (doubles each time) |
| `WHATSAPP_RETRY_MAX_MINUTES` | all | no | 360 | Longest retry delay |
| `WHATSAPP_TIMEOUT_MS` | all | no | 10000 | Provider request timeout |
| `WHATSAPP_JOB_INTERVAL_SECONDS` | all | no | 5 | Outbox worker interval |
| `WHATSAPP_CODE_TTL_MINUTES` | all | no | 10 | Verification code lifetime |
| `WHATSAPP_CODE_MAX_ATTEMPTS` | all | no | 5 | Wrong codes allowed per code |
| `WHATSAPP_CODES_PER_HOUR` | all | no | 5 | Codes per user per hour |
| `WHATSAPP_CODE_RESEND_SECONDS` | all | no | 60 | Wait between codes |

"production" means required when `NODE_ENV=production`; startup fails without it. Keep secrets in the ignored `.env` or the host's secret store, never in the repository. After changing any of these, restart the API.

Webhook URLs to give the providers:

- Meta: `https://<api host>/v1/integrations/whatsapp/meta/webhook` (GET for the subscription check, POST for events)
- WasenderAPI: `https://<api host>/v1/integrations/whatsapp/wasender/webhook`

## Meta WhatsApp Business Cloud API

### 1. Set up the account

1. Create a Meta app of type Business. Add the WhatsApp product, and link or create a WhatsApp Business Account (WABA).
2. Add and verify the business phone number. Copy its **Phone number ID**. This is not the phone number itself.
3. In Business Settings, create a **system user**, assign it the app and the WABA, and generate a permanent token with `whatsapp_business_messaging` (and `whatsapp_business_management` to manage templates). Temporary tokens from the API setup page expire after 24 hours.
4. Copy the **App secret** from App settings > Basic.

### 2. Get templates approved

Business-initiated WhatsApp messages must use approved templates.

Steps:

1. Open WhatsApp Manager > Account tools > Message templates > Create template.
2. Pick the category (AUTHENTICATION for the code, UTILITY for alerts), a lowercase name with underscores (for example `voyagehub_alert`) and the language.
3. Enter the content from the table below. Add sample values for each variable, for example "New offer received" and "https://app.example.com/workspace".
4. Submit. Review usually takes minutes, but can take up to 24 hours. Wait until the status is **Active - Approved** before you set the env var.
5. If a template is rejected, edit the content (keep alerts transactional, never promotional) and submit again.
 Create these in WhatsApp Manager > Message templates, in the language set in `META_WHATSAPP_TEMPLATE_LANGUAGE` (default `en`; it must match the template's language exactly, for example `en` or `en_US`).

| Purpose | Category | Content | Env var |
|---|---|---|---|
| Number verification | AUTHENTICATION | Copy-code button. Meta writes the text: `{{1}} is your verification code.` | `META_WHATSAPP_VERIFICATION_TEMPLATE` |
| Alerts (default for every type) | UTILITY | Body with exactly two variables, for example `VoyageHub: {{1}}. Open VoyageHub to see the details: {{2}}`. Add a footer such as "Reply STOP to stop these alerts". | `META_WHATSAPP_ALERT_TEMPLATE` (default `voyagehub_alert`) |

`{{1}}` is the alert type label and `{{2}}` is the app link. To use different templates for some types, set `META_WHATSAPP_TEMPLATE_MAP` to JSON. Each value is either a template name, or an object that sets `name`, an optional `language`, and `params`. `params` lists the body variables in order, using `label` and `link`:

```
META_WHATSAPP_TEMPLATE_MAP={"offer_submitted":"voyagehub_new_offer","booking_cancelled":{"name":"voyagehub_booking_cancelled","params":["link"]}}
```

The verification code is sent in both the body and the copy-code button (`components[1]`: `type: button`, `sub_type: url`, `index: "0"`), as Meta's copy-code send example shows. If your authentication template has no button, set `META_WHATSAPP_VERIFICATION_BUTTON=false`.

### 3. Configure the API

```
WHATSAPP_PROVIDER=meta
META_WHATSAPP_TOKEN=<system user token>
META_WHATSAPP_PHONE_NUMBER_ID=<phone number ID>
META_APP_SECRET=<app secret>
META_WEBHOOK_VERIFY_TOKEN=<long random string you choose>
META_WHATSAPP_VERIFICATION_TEMPLATE=voyagehub_verification
META_WHATSAPP_ALERT_TEMPLATE=voyagehub_alert
META_WHATSAPP_TEMPLATE_LANGUAGE=en
# optional
META_GRAPH_API_VERSION=v23.0
META_WHATSAPP_TEMPLATE_MAP={...}
```

Messages are sent with `POST https://graph.facebook.com/<version>/<phone number ID>/messages` and `Authorization: Bearer <token>`. In production, `META_APP_SECRET` and `META_WEBHOOK_VERIFY_TOKEN` are required. Without them, delivery statuses and STOP replies would be lost.

Pick a supported `META_GRAPH_API_VERSION`. The default `v23.0` is a placeholder; check Meta's changelog, because each version is retired about two years after release.

### 4. Subscribe the webhook

In the app's WhatsApp > Configuration page:

- Callback URL: `https://<api host>/v1/integrations/whatsapp/meta/webhook`
- Verify token: the value of `META_WEBHOOK_VERIFY_TOKEN`
- Subscribe to the `messages` field. This one field carries both delivery statuses and inbound messages.

Meta first calls `GET ...?hub.mode=subscribe&hub.verify_token=...&hub.challenge=...`. The API answers with the challenge only when the token matches. Every POST must carry `X-Hub-Signature-256: sha256=<HMAC-SHA256 of the raw body with the app secret>`. Requests with a missing or wrong signature get a 401 and change nothing. Meta retries failed deliveries for up to 7 days, and processing is idempotent: a status never moves backwards (sent, then delivered, then read), and "failed" only replaces "sent".

## WasenderAPI (unofficial)

1. Create a session in the WasenderAPI dashboard and link a WhatsApp number by scanning the QR code. Use a dedicated number, never a personal or main business number.
2. Copy the session's **API key**.
3. Turn on webhooks for the session. Set the URL to `https://<api host>/v1/integrations/whatsapp/wasender/webhook`, subscribe to `messages.update` (delivery status) and `messages.received` (for STOP replies), and copy the **webhook secret**.

```
WHATSAPP_PROVIDER=wasender
WASENDER_API_KEY=<session API key>
WASENDER_WEBHOOK_SECRET=<webhook secret>   # required in production
```

Messages are sent with `POST https://www.wasenderapi.com/api/send-message`, `Authorization: Bearer <API key>`, and the body `{ "to": "+E164", "text": "..." }`. WasenderAPI sends the webhook secret in `X-Webhook-Signature`, and the API compares it with `WASENDER_WEBHOOK_SECRET` in constant time.

Paid plans allow 256 messages a minute, or 1 message every 5 seconds with account protection turned on. Trial accounts allow 1 a minute. `WHATSAPP_MAX_PER_MINUTE` therefore defaults to 10 for WasenderAPI. Raise it only if account protection is off.

Unverified against the WasenderAPI docs, so check these on a test session first:

- Whether the `msgId` returned by send-message matches `data.key.id` in `messages.update`. If they differ, alerts stay "sent" and never show as delivered or read.
- The HTTP status codes for errors. The docs list error bodies but not their status codes.

## Delivery, retries and limits

- When a notification is created, a database trigger queues one `whatsapp_outbox` row for each organization member who has a verified number and chose that type. The idempotency key `alert:<notification id>:<user id>` stops duplicates.
- The worker runs every `WHATSAPP_JOB_INTERVAL_SECONDS` (5). Before sending, it checks again that the user still has a verified number, still wants that type, still belongs to the organization, and has not asked to delete the account. If any check fails, the row is marked `suppressed`.
- Retried with exponential backoff and jitter (`WHATSAPP_RETRY_BASE_SECONDS` 30, doubling, at most `WHATSAPP_RETRY_MAX_MINUTES` 360): network errors, timeouts, HTTP 429 and 5xx, and Meta codes 4, 80007, 130429, 131000, 131016, 131056 and 131057. A provider's Retry-After is honoured, and pauses all sending through that provider.
- Not retried, and marked `dead_letter` straight away: other 4xx errors (invalid parameters, template not approved, recipient not on WhatsApp, 24-hour window) and authentication errors (`provider_auth_failed`, for example an expired Meta token). After `WHATSAPP_MAX_ATTEMPTS` (6) attempts, retryable errors are also marked `dead_letter`.
- Sending is rate limited for each provider with a token bucket (`WHATSAPP_MAX_PER_MINUTE`: 600 for Meta, 10 for WasenderAPI).
- If the provider is disabled, queued rows wait as `blocked_config` and are sent once a provider is configured.
- Neither provider accepts an idempotency key. If the API crashes after a send but before the row is marked sent, the row is retried after 5 minutes, and the user may get that alert twice.

## Opt-in, verification and opt-out

- Numbers are normalized to E.164. Indian mobiles can be entered without `+91`, with a leading `0`, or as `91XXXXXXXXXX`. Other countries need `+` or `00` and the country code.
- Consent is recorded when the user submits the number (`consent_at`).
- Verification codes have 6 digits and expire after `WHATSAPP_CODE_TTL_MINUTES` (10). Only a salted HMAC of the code is stored. A code allows `WHATSAPP_CODE_MAX_ATTEMPTS` (5) tries, after which a new code is needed. A user can request at most `WHATSAPP_CODES_PER_HOUR` (5) codes an hour, and must wait `WHATSAPP_CODE_RESEND_SECONDS` (60) between codes. There is also a per-user request rate limit.
- Users can turn alerts off at any time under Notifications. A reply of STOP (also "unsubscribe", "stop all", "cancel", "end", "quit" or "opt out") through either provider's inbound webhook opts out every account using that number and cancels queued alerts. To opt in again, the user must give consent and verify the number again.
- Logs never contain tokens or full numbers. Numbers are masked, for example `+91******3210`. API responses show only the masked number.

## Endpoints

| Method and path | Purpose |
|---|---|
| `GET /v1/whatsapp` | Availability, provider, masked contact and status, and alert types with the user's choices |
| `POST /v1/whatsapp/contact` `{ phone, consent: true }` | Record consent and send a code (CSRF) |
| `POST /v1/whatsapp/verify` `{ code }` | Verify the number (CSRF) |
| `PUT /v1/whatsapp/alerts` `{ event_types: [...] }` | Choose alert types (CSRF) |
| `POST /v1/whatsapp/opt-out` | Withdraw consent (CSRF) |
| `GET/POST /v1/integrations/whatsapp/meta/webhook` | Meta subscription check, delivery statuses and inbound messages |
| `POST /v1/integrations/whatsapp/wasender/webhook` | WasenderAPI delivery statuses and inbound messages |

## Troubleshooting

| Symptom in Operations | Likely cause | Fix |
|---|---|---|
| Misconfigured | A required env var is missing or invalid (the message names it) | Set it and restart |
| Last error `provider_auth_failed` | Meta token expired or lost permissions, or the WasenderAPI key is wrong | Generate a new system-user token or API key, then restart |
| `meta_132001` | The template does not exist or is not approved in that language | Check the template name and language in WhatsApp Manager |
| `meta_132000` | The template's variable count does not match | Make the template's body variables match `params` (default: 2) |
| `meta_131026` | The recipient cannot receive WhatsApp messages | Nothing to do; the user should check the number |
| `provider_session_disconnected` | The WasenderAPI session logged out | Scan the QR code again in the WasenderAPI dashboard |
| Status webhook not configured | Webhook secrets missing | Set the secrets and subscribe the webhook as described above |
| Messages stay "sent" | The webhook is not subscribed, or (WasenderAPI) message IDs do not match | Check the webhook subscription in the provider dashboard |
