# Load testing

Use this before launch, before a marketing push, and after changes to matching, offers or the database plan. The script only sends `GET` requests, so it never creates, changes or deletes data.

## Before you start

1. Agree a test window. Never run against production during business hours. Prefer a staging copy on the same hosting and database plan.
2. For the `authenticated` scenario, sign in to a **test** account on the target and copy its session cookie (`lead_exchange_session=...`). Put it in `LOAD_TEST_SESSION_COOKIE` in your shell, not in a file you commit. Sign out of that session when you finish.
3. Rate limits stay on. A burst of `429` responses means the limits work; it is reported but not counted as a failure.

## Run it

```bash
# Local server, unauthenticated read paths (health, countries, destination search)
npm run load:test -- --url http://localhost:4000 --scenario public --concurrency 20 --duration 30

# Staging, signed-in reads, with a saved report
LOAD_TEST_SESSION_COOKIE='lead_exchange_session=<test session>' \
npm run load:test -- --url https://staging.example.com --confirm-host staging.example.com \
  --scenario authenticated --concurrency 10 --duration 60 --report reports/load-staging.json
```

| Option | Default | Meaning |
|---|---|---|
| `--url` | `LOAD_TEST_URL` or `http://localhost:4000` | API origin. Any non-local host also needs `--confirm-host <hostname>`. |
| `--scenario` | `public` | `health`, `public` or `authenticated` (needs `LOAD_TEST_SESSION_COOKIE`). |
| `--concurrency` | 20 | Parallel clients, 1-200. |
| `--duration` | 30 | Seconds, 1-600. |
| `--max-p95-ms` | 800 | Fails the run when overall p95 latency is higher. |
| `--max-error-rate` | 0.01 | Fails the run when network errors, 5xx, or unexpected 4xx exceed this share. |
| `--report` | none | Writes a JSON report (no cookie or secrets in it). |

The script exits with code 1 when a threshold is missed or authentication fails, so it can run in CI against a staging deployment.

## Reading the result

- **p95 above the target on `marketplace.requests`**: check slow queries in the database console and the request-list indexes first.
- **`health.ready` slow or failing**: the database connection pool is saturated or the database plan is too small.
- **Many `429`s**: lower `--concurrency`; one test account is limited per organization (`MARKETPLACE_READ_RATE_LIMIT_PER_MINUTE`, default 120).
- **401/403**: the test session expired or was signed out. Sign in again and update `LOAD_TEST_SESSION_COOKIE`.

Record the date, target, settings and the summary table in the ops log. Keep the JSON report with the launch evidence.

## Load test results (local, embedded DB)

**Date:** 2026-12-25. **Target:** `http://localhost:4300`, one `node src/server.js` process on a Windows 11 developer laptop with the embedded PGlite database (migrated, destinations and demo accounts seeded, development providers, `.env` and `DATABASE_URL` not loaded). Each run lasted 30 s. The laptop was also running other development work, so the numbers vary between runs.

| Scenario | Concurrency | Requests | Requests/s | p50 ms | p95 ms | p99 ms | Errors (5xx, network, unexpected 4xx) | 429 (rate limited) | Verdict (p95 <= 800 ms, errors <= 1%) |
|---|---|---|---|---|---|---|---|---|---|
| `health` (run 1) | 20 | 3,790 | 124.4 | 131 | 334 | 559 | 0 (0%) | 0 | PASSED |
| `health` (run 2) | 20 | 3,064 | 100.5 | 129 | 500 | 1,825 | 0 (0%) | 0 | PASSED |
| `public` | 5 | 2,725 | 90.3 | 23 | 182 | 362 | 0 (0%) | 851 (all on destination search) | PASSED |
| `public` (run 1) | 20 | 1,892 | 62.4 | 229 | 878 | 1,280 | 0 (0%) | 510 | FAILED (p95) |
| `public` (run 2) | 20 | 1,230 | 40.3 | 237 | 2,286 | 3,958 | 0 (0%) | 290 | FAILED (p95) |
| `authenticated` (demo agency) | 10 | 474 | 15.6 | 502 | 1,445 | 2,905 | 0 (0%) | 38 (marketplace read limit) | FAILED (p95) |

What this shows:

- No request failed. Every non-2xx response was a `429` from the existing rate limits (destination search and the per-organization marketplace read limit), which the script counts as protection, not errors.
- Tail latency rises above 800 ms at 10-20 concurrent clients. The embedded database runs in the same process and handles one query at a time, so every database-backed route queues behind the others. These numbers are a lower bound for a single process with an in-process database. They are **not** a prediction for production.

**Caveat:** production uses Neon PostgreSQL with a connection pool, on different hosting. Repeat the `public` and `authenticated` scenarios against a staging copy on the production plan (or against production in an agreed quiet window with `--confirm-host` and a test account) before launch, and record the results here. That run has not been done yet.
