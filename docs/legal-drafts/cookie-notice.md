# VoyageHub Cookie Notice — working draft

> **DRAFT — NOT APPROVED, NOT EFFECTIVE, NOT FOR PUBLICATION.** Confirm actual browser storage, domain configuration, lifetimes, and applicable consent rules before publishing.

**Operating entity:** `[[REGISTERED LEGAL ENTITY]]`  
**Effective date:** `[[TO BE SET AFTER COUNSEL APPROVAL]]`  
**Contact:** `[[MONITORED PRIVACY EMAIL]]`

## What the service uses

The service uses strictly necessary cookies to keep a user signed in and to complete multifactor sign-in. They support authentication and protection of authenticated actions. They are not intended for advertising.

| Cookie | Purpose | Draft lifetime |
|---|---|---|
| `lead_exchange_session` (or configured session cookie name) | Authenticated session and CSRF-protected actions | Configured session lifetime; verify the deployed setting |
| `lead_exchange_session_mfa_challenge` (or configured name) | Short-lived MFA sign-in challenge | Configured MFA challenge lifetime; verify the deployed setting |

The cookie names above reflect the current default configuration and may differ in a deployment.

## Browser controls

Browsers can block or delete cookies, but doing so may prevent sign-in or secure use of the service. `[[Counsel: confirm whether consent is required for these cookies in each launch jurisdiction and provide the required controls/notices.]]`

## Other storage

`[[Confirm whether the frontend or any provider uses local storage, session storage, pixels, analytics, embedded content, or other device storage. Add each actual technology and purpose before publication.]]`

## Contact

Send privacy questions to `[[MONITORED PRIVACY EMAIL AND BUSINESS ADDRESS]]`.
