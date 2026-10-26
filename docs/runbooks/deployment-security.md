# Deployment Security Audit

Date: 2026-10-22. Status: changes implemented, deployment approval blocked pending executable and infrastructure verification. No live credential values are included here. Existing unrelated work has been preserved.

## Check Results

| Check | Initial result | Change / current verification status |
| --- | --- | --- |
| 1. Environment variables | FAIL: production required a database but could start with missing encryption/email credentials; some settings bypassed schema validation. | Production startup validates an authenticated database URL, HTTPS frontend origin, provider-specific email credentials, sender, four distinct canonical base64 32-byte encryption keys, enabled email verification and secure webhook URLs. Port, cookie name, CORS origins, proxy ranges and limits are validated. Optional feature settings retain documented defaults or fail validation when selected but incomplete. New tests have not executed. |
| 2. Debug removal | PASS for source scan: no debugger statements, security TODO/FIXME markers, debug/backdoor/seed routes or usable hardcoded credentials found. Verbose startup logging was unnecessary. | Startup now emits one operational message. Production defaults to non-debug mode and rejects `DEBUG` and inspector options in `NODE_OPTIONS`. Real administrative, import and migration tools remain authenticated or operator-only. `/v1/webhooks/endpoints/:endpointId/test` is an authenticated, capability-checked, CSRF-protected, rate-limited product feature, not a backdoor. No inactive commented-out code blocks were found. |
| 3. Error handling | FAIL: generic unexpected errors existed, but no correlation IDs; configuration errors could escape during module loading. | Middleware generates an untrusted-input-independent UUID per request, returns `X-Correlation-ID` and includes the ID in JSON error bodies. Unexpected/parser errors are generic; 5xx error messages are scrubbed. Logs contain only correlation ID, status, route template, safe category and SQLSTATE where applicable, not raw requests, tokens, errors or SQL. Startup failures print safe configuration field names or a generic operational message. Tests have not executed. |
| 4. Headers | FAIL: API had only cache/referrer protections. | Added Helmet with nosniff, DENY framing, one-year HSTS and self-only script CSP before body parsing and routing. Added matching frontend static-host and preview headers. Removed inline print-window scripts so script CSP need not permit inline JavaScript. Runtime headers, build and browser print behavior remain unverified. |
| 5. Rate limiting | FAIL against requested defaults: auth was 10 per 15 minutes; email actions were 5 per hour. | Login and MFA allow at most 5 failed attempts per minute per IP by default; registration allows 5 per minute; email-security requests allow 3 per hour. Configuration may tighten but not weaken these thresholds. Successful login/MFA requests do not consume failed-attempt quotas. Confirmation tokens use a separate limited counter from email issuance. Every auth mutation is covered. Tests have not executed. |
| 6. CORS | No wildcard CORS found, but no explicit browser-origin policy. | Added maintained CORS middleware with exact-origin allowlisting from `APP_BASE_URL` plus optional `CORS_ALLOWED_ORIGINS`; HTTPS only in production. Untrusted origins receive 403, cookies use credentialed CORS, preflight is handled, and no wildcard is emitted. Non-browser/same-origin traffic remains supported. Live proxy/origin behavior remains unverified. |
| 7. Database | FAIL in code: production URL could select insecure SSL modes; remote firewall/authentication settings unavailable. | Production `pg` options force TLS with `rejectUnauthorized: true`, reject default passwords, insecure SSL modes and query overrides of host/authentication. Removed connection-string SSL options that could override verified TLS. Infrastructure requirements below remain unverified. |

## Required Production Configuration

Set secrets through the deployment platform, not Git. The full template is `../../.env.example`.

- `NODE_ENV=production`; run `npm start`, not the watch/dev server. The production entrypoint defaults to production before dotenv is loaded. Development must be explicitly selected.
- `DATABASE_URL`: a dedicated authenticated PostgreSQL URL with a non-default generated password. Certificate verification is mandatory; for a private CA, install its trust chain using the runtime's trusted-CA mechanism, such as `NODE_EXTRA_CA_CERTS`. Do not use `NODE_TLS_REJECT_UNAUTHORIZED=0`.
- `APP_BASE_URL`: the exact HTTPS frontend origin, without credentials, query, fragment or a non-root path. It is also the default allowed browser origin.
- `EMAIL_PROVIDER`, `NOTIFICATION_EMAIL_FROM` and either `RESEND_API_KEY` or `SMTP_HOST`, `SMTP_USER`, `SMTP_PASS`. SMTP requires TLS in production. Port defaults to 587; implicit TLS is selected for port 465 or `SMTP_SECURE=true`.
- `EMAIL_TOKEN_ENCRYPTION_KEY`, `MFA_ENCRYPTION_KEY`, `GUEST_DATA_ENCRYPTION_KEY`, `WEBHOOK_SECRET_ENCRYPTION_KEY`: four distinct base64-encoded 32-byte keys. Do not change deployed encryption keys without migrating encrypted records.
- Storage remains optional; when enabled, its existing provider-specific bucket/container/credential validation applies, and production also requires the configured malware scanner. S3 may use a workload IAM role rather than static keys.
- Optional `CORS_ALLOWED_ORIGINS` is a comma-separated list of exact additional HTTPS frontend origins, never `*`.
- Optional `TRUST_PROXY` must list only actual proxy IPs or CIDRs. Empty trusts no forwarded headers. Boolean trust-all and `/0` networks are rejected. Set this according to the real hosting topology, not an assumed number of proxy hops.

There is no JWT auth-secret setting: this application uses random opaque sessions with hashed token storage. No unused JWT, Stripe, Supabase or OAuth secret has been invented. The public CRM URL remains the only allowlisted frontend environment definition.

## Rate-Limit Deployment Conditions

The existing `express-rate-limit` store is in-process. The defaults above are effective for one API process. Multiple processes/replicas require a shared maintained rate-limit store or equivalent global edge limits before claiming the same global per-IP thresholds. Verify that your trusted reverse proxy removes/overwrites client-supplied forwarding headers; otherwise IP-based limits can be bypassed. Do not expose the backend directly around the trusted proxy.

## Infrastructure Gates

These cannot be proven by reading the code and are not marked as passed:

1. Database provider/network: require authenticated connections (no `trust` authentication), disable public access where possible or restrict ingress to approved application networks, and use a non-superuser application role with only necessary privileges. Do not publish a local PostgreSQL port on all interfaces.
2. Database transport: confirm an actual application connection uses TLS with a valid certificate and that invalid/untrusted certificates fail. Check `pg_stat_ssl` or the managed database's session diagnostics privately.
3. HTTPS proxy/static host: verify redirects and all four requested headers on HTML, JavaScript/assets, API success/error/429 and preflight responses, plus proxy-generated error pages. HSTS has effect only over HTTPS. `frontend/public/_headers` is supported by Netlify/Cloudflare Pages; configure equivalent native rules elsewhere.
4. Route frontend `/api` requests to the API without exposing secrets. The frontend's default `connect-src 'self'` assumes that same-origin routing. If intentionally hosting the API on a separate origin, allow only that exact HTTPS origin in the frontend CSP and verify cookie SameSite/domain behavior.
5. Run the verification commands below and the full backend suite. Exercise login, MFA, recovery, API errors, exports/printing and actual signed storage images under the production CSP. Complete a real email delivery check without logging recipient details or tokens.

## Verification Commands

From the workspace root:

```powershell
npm --prefix backend ci
npm --prefix backend run test:deployment
npm --prefix frontend ci
npm --prefix frontend run build
npm --prefix backend test
```

`test:deployment` exercises pure production-setting/TLS-option validation, API headers, CORS, error redaction/correlation, auth rate-limit thresholds and email payload privacy without requiring a live database. Integration tests still need a stable PGlite runtime; earlier work on this machine encountered WebAssembly initialization/memory failures. Do not use that prior result to declare the current tests passed.

This turn's execution was blocked: the VS Code task runner repeatedly reported no terminal, so dependency installation, lockfile installation verification, tests and the frontend build were not run. Helmet/CORS versions and integrity metadata were obtained from the npm registry and added to the manifests; `npm ci` must succeed before startup. Editor diagnostics reported no errors in the edited files; that is not an executable verification or security certification.