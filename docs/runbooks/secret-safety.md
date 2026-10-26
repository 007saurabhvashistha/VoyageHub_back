# Secret Safety Audit

Audit date: 2026-10-22. Credential values are deliberately omitted.

## Credential Inventory

No live secret string literals were found in application source, configuration examples, scripts, comments, SQL, documentation text or the production frontend bundle. Live database credentials and four encryption keys were already in the ignored backend `.env`; they were not moved or changed during this audit.

| Credential | Location / consumer | Resolution |
| --- | --- | --- |
| Primary PostgreSQL URL and password | Local `.env`: `DATABASE_URL`; `src/db/connect.js` | Already server-side environment only. Connection failures now use a generic error. |
| Direct backup PostgreSQL URL and password | Local `.env`: `BACKUP_DATABASE_URL`; `scripts/backup-database.js` | Already server-side environment only. Raw provider/tool errors no longer enter logs or operation records. |
| Email-action token encryption key | Local `.env`: `EMAIL_TOKEN_ENCRYPTION_KEY`; `src/utils/emailActionTokens.js` | Already server-side environment only. Placeholder documented in `.env.example`. |
| MFA encryption key | Local `.env`: `MFA_ENCRYPTION_KEY`; `src/server.js` | Already server-side environment only. Placeholder documented in `.env.example`. |
| Guest-data encryption key | Local `.env`: `GUEST_DATA_ENCRYPTION_KEY`; `src/server.js` | Already server-side environment only. Placeholder documented in `.env.example`. |
| Webhook secret encryption key | Local `.env`: `WEBHOOK_SECRET_ENCRYPTION_KEY`; `src/server.js` | Already server-side environment only. Placeholder documented in `.env.example`. |
| SMTP account / password | Local `.env`: `SMTP_USER` / `SMTP_PASS`; `src/services/smtpEmailDelivery.js` | Account is environment-configured; password is empty locally. Configure it privately before relying on SMTP delivery. |
| Restore-drill PostgreSQL URL | `scripts/restore-drill.js`: `RESTORE_DRILL_DATABASE_URL` | No literal found; environment-only. Placeholder documented in `.env.example`. |
| Resend API key | `src/services/resendEmailDelivery.js`: `RESEND_API_KEY` | No live value found; environment-only. |
| S3 credentials | `src/config/index.js`: `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`; AWS default credential chain | No live values found. Use backend environment variables or a workload IAM role. |
| Azure storage credentials | `src/config/index.js`: `AZURE_STORAGE_CONNECTION_STRING`, `AZURE_STORAGE_ACCOUNT_KEY` | No live values found; environment-only. Example now lists account name and key separately. |

Fixed test-only credentials were not production secrets, but were removed to avoid embedded credential literals:

| Files | Removed fixtures | Replacement |
| --- | --- | --- |
| `test/auth.test.js` | Registration/reset passwords; fixed encryption keys | `randomUUID()` passwords and `randomBytes(32)` keys. |
| `test/destinationRouting.test.js` | Registration/login password; fixed encryption keys | Per-run generated password and keys. |
| `test/hotelierPerformance.test.js` | Registration/login password; fixed encryption keys | Per-run generated password and keys. |
| `test/hotelOwnershipVerification.test.js` | Registration/login password; fixed encryption keys | Per-run generated password and keys. |
| `test/offerComparisonRatings.test.js` | Registration/login password; fixed encryption keys | Per-run generated password and keys. |
| `test/marketplace.test.js` | Account/invitation passwords, SMTP password, provider API key, CRM access token, encryption keys | Per-run generated passwords/tokens/keys; mock provider calls remain isolated. |
| `test/operations.test.js` | Account password, encryption/signing keys, credential-bearing database/webhook URLs | Per-run generated values; URL fixtures use the standard URL API. |

## Browser And Response Boundary

The frontend uses Vite, whose usual public prefix is `VITE_`, not just `NEXT_PUBLIC_` or `REACT_APP_`. Automatic exposure is now disabled with `envPrefix: []`. The only explicit public environment definition is `VITE_AVIAT_CRM_API_BASE_URL`; credentials, query parameters and fragments are rejected in that URL. All environment-file variants except `.env.example` are ignored in both repositories.

No Supabase, Stripe, OpenAI, SendGrid, Twilio, Firebase, OAuth client-secret or JWT signing-key integration was found. The app uses opaque sessions rather than a configured JWT signing secret. This is not a verification of any external Supabase project's RLS: if added later, enable RLS and verify policies on every exposed table before allowing an anon key into a browser. Supabase service-role keys, Stripe secret/restricted keys, provider credentials and OAuth/JWT secrets must remain server-side. Only Stripe publishable keys may be public.

API responses use `Cache-Control: no-store`. Database readiness and unexpected API errors return generic messages. Operational scripts no longer log/store raw error messages; PostgreSQL-tool failures omit stderr. The admin operations response masks historical `details.error` fields. Existing stored records, files and external logs were not rewritten and should be reviewed privately for previous leakage.

User-owned MFA setup secrets, recovery codes, CSRF tokens and newly created API/webhook credentials must still reach the authenticated owner through their intended workflows. CRM export accepts an authenticated user's transient CRM token. These are runtime values, not embedded application credentials; moving them into a shared deployment environment would break tenant isolation. Listing endpoints must not return stored bearer tokens or decrypted webhook/MFA secrets.

## Git History And Rotation

Rotate any previously hardcoded secrets immediately. Deleting a literal does not remove it from Git history, clones, caches, logs or deployed bundles. Revoke exposed API keys and database passwords at the issuer. Rotate encryption keys using a planned re-encryption migration; replacing them blindly can make stored data unreadable.

Both independent local repositories were checked: eight reachable backend commits and nine reachable frontend commits. No private environment file was tracked or added in the inspected history; only the backend `.env.example` was tracked. Added historical lines were scanned for common provider/private-key/JWT formats and exact matches to current private credential values and database passwords, without printing values. No such matches were found. Fixed dummy credentials do remain in older test revisions; they are not live credentials.

This covers reachable local Git history, not deleted/unreachable objects, unfetched remote branches, forks, CI logs or external deployments. A clean pattern scan is not proof that an unknown credential format was never present. Do not rewrite history or rotate production keys without coordinating deployment and data recovery.

## Verification

Source and built text assets were scanned for provider keys, private keys, JWTs, credential-bearing URLs, literal credential assignments and exact private-environment matches. Dependency directories, Git internals, local database/backup contents and binary planning documents were excluded; never publish the local database or backups.

Focused checks passed for generic API/readiness errors, no-store headers, private startup errors, PostgreSQL-tool diagnostics, encoded passwords, historical admin-error masking and Vite public-URL restrictions. The production frontend build passed. The complete backend run did not pass: PGlite failed to initialize during destination-routing tests and remaining tests were cancelled. Node's default optimizing WebAssembly compiler also crashed with native memory errors; `node --liftoff-only --test --test-concurrency=1` allowed focused database tests and the initial full-suite tests to run. Complete the backend suite in a stable runtime before deployment.