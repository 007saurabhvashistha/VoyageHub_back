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

## Server-side latency (Server-Timing)

Every API response carries a `Server-Timing` header with the time spent inside the Node process, which does not include the network:

```
Server-Timing: db;dur=3.1;desc="2 queries", total;dur=4.6
```

- `total` is the time from the request entering Express to the response headers being written.
- `db` is the time spent waiting on database queries for that request. Queries run in parallel are summed, so `db` can exceed `total`.
- `desc="N queries"` (the query count) appears in development and test. In production it appears only with `PERF_QUERY_COUNT=1`. A high count on a list endpoint usually means an N+1 pattern.
- The access log line (`http_request`) has the same numbers as `durationMs`, `dbMs` and, when query counting is on, `dbQueries`.
- `PERF_SLOW_QUERY_MS=50` logs a `slow_query` warning for each query slower than 50 ms. The log has the request id and the first 160 characters of the SQL, never the values.
- `SERVER_TIMING=off` removes the header if you must hide timing from clients.

### Checking it in production

1. Open the app, then DevTools > Network. Select an API request, then the **Timing** tab. The "Server Timing" section shows `total` and `db`. The rest of the waterfall is network, TLS and queueing.
2. From a shell: `curl -s -o /dev/null -D - https://api.example.com/v1/health/ready | grep -i server-timing`. With a test session cookie you can check signed-in routes the same way.
3. `GET /v1/health/ready` also returns `latencyMs.database`, the round trip of `SELECT 1` from the API to the database. If this is above 5 ms, the API and the database are not in the same region, or the pool is saturated.

## Performance budget

| Kind of endpoint | Target server time (`total`, p50) | Examples |
|---|---|---|
| Cached reads and reads with no database work | <= 5 ms | `/v1/health/live`, `/v1/reference-data`, `/v1/reference-data/countries`, `/v1/reference-data/destination-countries` |
| Simple indexed reads (1-3 queries) | <= 20 ms | `/v1/auth/me`, `/v1/health/ready`, notifications, request detail, hotel inventory, reports |
| Heavy lists and comparisons | <= 50 ms | marketplace request lists, offer comparison, bookings |

These budgets cover only the time inside the API. What the user waits for also includes network latency to the API, TLS, and every round trip from the API to the database. Each query adds roughly one API-to-database round trip, about 0.5-1 ms when both are in the same region and 30-100 ms or more when they are not. To keep end-user latency low:

- Run the API and Neon in the **same cloud region**. This matters more than any code change: an endpoint making 3 queries across regions spends 100-300 ms on the network alone.
- Use Neon's **pooled connection string** (PgBouncer, `-pooler` in the hostname) for the API. Keep `DB_POOL_MAX` multiplied by the number of API instances below the pooler's limit. Migrations and `pg_dump` backups use the direct connection string (`BACKUP_DATABASE_URL`).
- Keep the Neon compute warm for production (disable scale-to-zero, or accept that the first request after an idle period takes hundreds of milliseconds).
- Re-run the measurement below after changes to hot routes. A query count that rises on an unchanged route is a regression.

### What the API does to stay within budget

- An **in-process read cache** holds platform settings, current legal documents and the destination-country picker. It is enabled only for the API's own pool in `src/server.js`. Admin changes invalidate it after commit, so the change is visible on the next request to that instance. Other instances see the change after `READ_CACHE_TTL_MS` (default 30 s) at the latest. Reads inside a transaction always go to the database. Sessions, roles and permissions are **not** cached: revoking a session or changing a role takes effect on the next request on every instance.
- The session query also loads the user's accepted legal documents. With the legal cache, the "pending terms" check on every signed-in request needs no extra query.
- Independent queries run in parallel (`Promise.all`): offer parts, offer comparison, booking detail, request detail, notifications and the seller request list.
- Migration `046_read_path_indexes.sql` adds `notifications(organization_id, created_at DESC)` for the notification feed (it removes a sort) and `offers(seller_organization_id, created_at DESC)` for the seller offer inboxes.
- gzip/brotli compression applies to JSON responses over 1 KB (brotli quality 4). It is skipped for `/v1/auth` and `/v1/account` responses, which carry session secrets, so they cannot serve as a BREACH oracle. Reference data stays cacheable by browsers (`Cache-Control` plus Express's weak `ETag`, which answers `304 Not Modified`).
- Lists that used to be unbounded (`/v1/marketplace/requests`, `/v1/marketplace/offers`, `/v1/marketplace/offer-library`, `/v1/marketplace/request-templates`) accept optional `?limit=` (default 500, max 1000) and `?offset=`. They set `X-Next-Offset` when more rows exist. The response body is unchanged.
- Pool and server limits come from env with production-safe defaults: `DB_POOL_MAX=10`, `DB_POOL_CONNECTION_TIMEOUT_MS=5000`, `DB_STATEMENT_TIMEOUT_MS=15000`, `DB_IDLE_IN_TRANSACTION_TIMEOUT_MS=30000`, `HTTP_KEEP_ALIVE_TIMEOUT_MS=65000`, `HTTP_HEADERS_TIMEOUT_MS=66000`, `HTTP_REQUEST_TIMEOUT_MS=120000`. Statement timeouts apply only to the API process, never to migrations or scripts.
- Database failures a client can retry (lost connection, pool exhausted, statement timeout, deadlock or serialization failure) answer `503 SERVICE_UNAVAILABLE` with `Retry-After: 5`. Other database errors stay `500`. Neither response contains database details. `/v1/health/ready` answers 503 when `SELECT 1` takes longer than `HEALTH_DB_TIMEOUT_MS` (default 2000).

## Measuring server time locally

`scripts/perf-bench.js` signs in to the demo accounts and creates marketplace data on first run: 24 requests, DMC and hotel offers, hotel inventory and one award. It then calls each hot endpoint sequentially (one client) and reports the p50 and p95 of the `Server-Timing` total, the database time, the query count and the response size and encoding. It finishes with a short concurrent mix (default 8 clients for 10 s, client-side latency). It refuses non-local targets.

1. Start an isolated backend on the embedded database the same way `VoyageHub_front/e2e/support/start-backend.mjs` does. Point `DOTENV_CONFIG_PATH` at a missing file so `.env` and `DATABASE_URL` are never loaded. Set `LOCAL_DATABASE_DIRECTORY` to a scratch folder, run `scripts/migrate.js`, seed the India > Rajasthan > Jaipur destinations (`VoyageHub_front/e2e/support/seed-destinations.mjs`), run `scripts/seed-demo.js`, then start `src/server.js` with `NODE_ENV=development`, `PORT=4300`, `MARKETPLACE_READ_RATE_LIMIT_PER_MINUTE=1000000` and `DESTINATION_SEARCH_RATE_LIMIT_PER_MINUTE=1000000`.
2. `node scripts/perf-bench.js --url http://localhost:4300 --iterations 80 --report reports/perf.json`

The embedded database (PGlite) is WebAssembly Postgres running inside the API process, and it runs one query at a time. A trivial indexed query takes about 2-7 ms there, against about 0.1-0.5 ms of execution on a real Postgres server. Read its numbers as an upper bound per query. The query count carries over to production unchanged. Concurrency numbers from the embedded database say nothing about production, because every request queues behind one connection.

### Results, before and after the optimisation (2026-12-25/26, embedded database)

Measured with `scripts/perf-bench.js` (80 sequential requests per endpoint, after 5 warm-up requests). The target was a freshly started `node src/server.js` with the demo seed and the generated marketplace data, on a Windows 11 laptop that was also running other agents' test suites. Run-to-run noise was large: the same build measured 2-3x slower while tests ran next to it. Each figure below is therefore the best p50 of two runs of the same build. The query counts are exact and repeatable. "Server" means the `Server-Timing` total: time inside the API process, with no network.

| Endpoint | Queries before | after | Server p50 before (ms) | p95 before | Server p50 after (ms) | p95 after | Compressed |
|---|---|---|---|---|---|---|---|
| health.live | 0 | 0 | 0.5 | 0.8 | 0.3 | 0.8 | no (<1 KB or auth) |
| health.ready | 1 | 1 | 2.7 | 23.6 | 1.9 | 4 | no (<1 KB or auth) |
| auth.me | 2 | 1 | 10.5 | 46.7 | 6.3 | 10.6 | no (<1 KB or auth) |
| reference-data | 9 | 0 | 19.5 | 37.8 | 1.4 | 2.8 | br |
| reference.countries | 0 | 0 | 0.7 | 1.1 | 1 | 1.9 | br |
| reference.destinations?q=jai | 2 | 1 | 5 | 8.6 | 5.7 | 8.9 | no (<1 KB or auth) |
| reference.destination-countries | 6 | 0 | 9.4 | 18.6 | 0.4 | 0.9 | no (<1 KB or auth) |
| agency requests list | 4 | 3 | 19.3 | 31.2 | 23 | 33.3 | br |
| agency request detail | 6 | 5 | 12.2 | 20.6 | 16.1 | 22.6 | br |
| agency offer comparison | 9 | 8 | 17.2 | 29.1 | 13 | 21.7 | br |
| seller (dmc) requests list | 6 | 4 | 20.9 | 36.1 | 16.1 | 20.8 | br |
| seller (dmc) request detail | 4 | 3 | 9.1 | 15.9 | 7.1 | 14.5 | no (<1 KB or auth) |
| seller (dmc) offers list | 4 | 3 | 10.9 | 16.3 | 10.3 | 22.6 | br |
| hotel requests list | 6 | 4 | 21.6 | 32.9 | 17.9 | 30.4 | br |
| hotel inventory (60 days) (b) | 4 | 3 | 28.1 | 44.1 | 8.6 | 13.8 | br |
| hotel properties (b) | 5 | 4 | 35.1 | 140.9 | 8.9 | 16.6 | no (<1 KB or auth) |
| notifications (agency) | 4 | 3 | 8.9 | 12.9 | 6.8 | 10.4 | br |
| notifications (dmc) | 4 | 3 | 6.6 | 10.3 | 6.5 | 9.1 | br |
| bookings list (agency) | 6 | 3 | 26.5 | 39 | 25.6 | 38.2 | no (<1 KB or auth) |
| booking detail (agency) | 8 | 5 | 22.1 | 31.2 | 22.7 | 50.8 | no (<1 KB or auth) |
| reports agency (a) | 3 | 2 | 7 | 10.9 | 17.9 | 23.2 | no (<1 KB or auth) |
| reports seller (dmc) (a) | 3 | 2 | 5.5 | 7 | 14.5 | 18.7 | no (<1 KB or auth) |
| reports hotel (a) | 3 | 2 | 9 | 13.1 | 13.6 | 18.3 | no (<1 KB or auth) |

(b) Before value from the second baseline run (the first used a wrong inventory URL). (a) After value from a run on a loaded machine, because the clean runs hit the new report rate limit (429). Read these as "no regression", not as a slowdown: the same 2 queries measured 5.6-7.6 ms in the clean run, where 429s were mixed in.

Concurrent mix (8 clients, 10 s, `auth.me`, the agency request list, notifications, `reference-data` and `health.ready`, measured client-side): 56 req/s, p50 80 ms, p95 383 ms before. After: 41-59 req/s, p50 67-177 ms, p95 115-380 ms. The embedded database runs one query at a time, so this mostly measures queueing. It is not a production prediction.

What it shows:

- The cached reads (`reference-data`, `destination-countries`) dropped from 9 and 6 queries to 0, and from 9-20 ms to under 2 ms. Every signed-in request saves the pending-terms query. `auth.me` is now one query, at about 6 ms on the embedded database.
- Every hot endpoint makes fewer queries. On real Postgres in the same region each query costs about 0.5-1 ms in round trip plus execution. Endpoints of 1-5 queries should then land well inside 20 ms.
- The heaviest reads stay at 15-25 ms on the embedded database: the request lists, offer comparison and bookings. They run one large SQL statement with several correlated subqueries, and PGlite executes it in 10-20 ms. That cost is the WebAssembly engine, not the network or extra queries. Measure them again on staging (Neon, same region) before deciding whether they need rewriting.
