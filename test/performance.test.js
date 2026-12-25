import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { createApp } from '../src/app.js';
import { EmbeddedPostgresPool } from '../src/db/embeddedPool.js';
import { createTotpEnrollment } from '../src/services/totp.js';
import { disableReadCache, enableReadCache } from '../src/services/readCache.js';
import { getSetting, getSettings } from '../src/services/platformSettings.js';
import { listWindow } from '../src/utils/pagination.js';
import { isTransientDatabaseError } from '../src/utils/httpSecurity.js';
import { apiPoolOptions } from '../src/db/connect.js';

const migrationDirectory = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const migrations = await Promise.all((await readdir(migrationDirectory)).filter((name) => name.endsWith('.sql')).sort()
  .map((name) => readFile(`${migrationDirectory}${name}`, 'utf8')));
const tokenKey = randomBytes(32);
const mfaKey = randomBytes(32);
const testPassword = randomUUID();
const quietLogger = { info() {}, warn() {}, error() {}, debug() {} };

async function startApp(context, { cache = true } = {}) {
  const database = new PGlite();
  await database.waitReady;
  const pool = new EmbeddedPostgresPool(database);
  for (const migration of migrations) await pool.exec(migration);
  if (cache) enableReadCache(pool, { ttlMs: 60000 });
  const server = createApp({
    pool, secureCookies: false, tokenEncryptionKey: tokenKey, mfaEncryptionKey: mfaKey, emailDelivery: async () => {},
    logger: quietLogger, metrics: { serverTiming: true, queryCount: true },
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  context.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    disableReadCache(pool);
    await pool.end();
  });
  return { pool, baseUrl };
}

let counter = 0;
async function register(pool, baseUrl, { admin = false } = {}) {
  counter += 1;
  const email = `perf-${counter}-${randomUUID().slice(0, 8)}@example.test`;
  const response = await fetch(`${baseUrl}/v1/auth/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ full_name: `Perf Person ${counter}`, organization_name: `Perf Org ${counter}`, email, country_code: 'IN', business_type: 'agency', password: testPassword }),
  });
  assert.equal(response.status, 201, await response.clone().text());
  const account = await response.json();
  await pool.query('UPDATE users SET email_verified_at = NOW() WHERE id = $1', [account.user.id]);
  const login = await fetch(`${baseUrl}/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password: testPassword, business_type: 'agency' }) });
  assert.equal(login.status, 200);
  if (admin) {
    await pool.query('UPDATE users SET is_platform_admin = TRUE WHERE id = $1', [account.user.id]);
    await pool.query('INSERT INTO user_mfa (user_id, secret_ciphertext, enabled) VALUES ($1, $2, TRUE)', [account.user.id, createTotpEnrollment(email, mfaKey).secretCiphertext]);
  }
  return { session: await login.json(), cookie: login.headers.get('set-cookie').split(';')[0], organizationId: account.organization.id, userId: account.user.id };
}

async function api(baseUrl, path, account, { method = 'GET', body, headers: extraHeaders = {} } = {}) {
  const headers = { ...extraHeaders };
  if (account) headers.cookie = account.cookie;
  if (method !== 'GET') {
    headers['content-type'] = 'application/json';
    headers['x-csrf-token'] = account.session.csrfToken;
  }
  const response = await fetch(`${baseUrl}${path}`, { method, headers, ...(method !== 'GET' ? { body: JSON.stringify(body ?? {}) } : {}) });
  const text = await response.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: response.status, body: parsed, headers: response.headers };
}

function queriesOf(response) {
  const match = /db;dur=[\d.]+;desc="(\d+) queries"/.exec(response.headers.get('server-timing') ?? '');
  return match ? Number(match[1]) : null;
}

test('Server-Timing reports total and database time, with query counts when enabled', async (context) => {
  const { pool, baseUrl } = await startApp(context, { cache: false });
  const live = await api(baseUrl, '/v1/health/live');
  assert.match(live.headers.get('server-timing'), /^db;dur=0;desc="0 queries", total;dur=[\d.]+$/);
  const ready = await api(baseUrl, '/v1/health/ready');
  assert.equal(ready.status, 200);
  assert.equal(queriesOf(ready), 1);
  assert.equal(typeof ready.body.latencyMs.database, 'number');
  const agency = await register(pool, baseUrl);
  const me = await api(baseUrl, '/v1/auth/me', agency);
  assert.equal(me.status, 200);
  assert.ok(queriesOf(me) >= 1);

  const production = createApp({ metrics: { serverTiming: true, queryCount: false } }).listen(0, '127.0.0.1');
  await once(production, 'listening');
  context.after(() => new Promise((resolve) => production.close(resolve)));
  const plain = await fetch(`http://127.0.0.1:${production.address().port}/v1/health/live`);
  assert.match(plain.headers.get('server-timing'), /^db;dur=0, total;dur=[\d.]+$/);
});

test('cached platform settings change immediately after an admin update', async (context) => {
  const { pool, baseUrl } = await startApp(context);
  const admin = await register(pool, baseUrl, { admin: true });

  const before = await api(baseUrl, '/v1/reference-data', admin);
  assert.equal(before.body.limits.maxOffersPerRequest, 10);
  const warm = await api(baseUrl, '/v1/reference-data');
  assert.equal(queriesOf(warm), 0, 'a warm read is served from the cache');

  const updated = await api(baseUrl, '/v1/admin/settings/max_offers_per_request', admin, { method: 'PUT', body: { value: 7 } });
  assert.equal(updated.status, 200);
  assert.equal((await api(baseUrl, '/v1/reference-data')).body.limits.maxOffersPerRequest, 7);
  assert.equal(await getSetting(pool, 'max_offers_per_request'), 7);
  assert.deepEqual(await getSettings(pool, ['max_offers_per_request', 'monetization_credits_enabled']), { max_offers_per_request: 7, monetization_credits_enabled: false });
});

test('settings read inside a transaction bypass the cache', async (context) => {
  const { pool } = await startApp(context);
  assert.equal(await getSetting(pool, 'credits_per_offer'), 1);
  await pool.query(`INSERT INTO platform_settings (setting_key, setting_value) VALUES ('credits_per_offer', '3'::jsonb)`);
  assert.equal(await getSetting(pool, 'credits_per_offer'), 1, 'an out-of-band write waits for the TTL or an invalidation');
  const client = await pool.connect();
  try {
    assert.equal(await getSetting(client, 'credits_per_offer'), 3);
  } finally {
    client.release();
  }
});

test('newly published legal documents are required right away despite the cache', async (context) => {
  const { pool, baseUrl } = await startApp(context);
  const admin = await register(pool, baseUrl, { admin: true });
  const agency = await register(pool, baseUrl);
  assert.deepEqual((await api(baseUrl, '/v1/auth/me', agency)).body.pendingLegalDocuments, []);
  assert.equal((await api(baseUrl, '/v1/marketplace/request-templates', agency)).status, 200);

  const published = await api(baseUrl, '/v1/admin/legal/documents', admin, { method: 'POST', body: {
    document_type: 'terms', title: 'Terms of service', body: 'These terms explain how the marketplace may be used by agencies and sellers.'.repeat(2),
  } });
  assert.equal(published.status, 201, JSON.stringify(published.body));

  const me = await api(baseUrl, '/v1/auth/me', agency);
  assert.deepEqual(me.body.pendingLegalDocuments.map((document) => document.id), [published.body.document.id]);
  const blocked = await api(baseUrl, '/v1/marketplace/request-templates', agency);
  assert.equal(blocked.status, 403);
  assert.equal(blocked.body.error.code, 'LEGAL_ACCEPTANCE_REQUIRED');

  const accepted = await api(baseUrl, '/v1/legal/acceptances', agency, { method: 'POST', body: { document_ids: [published.body.document.id] } });
  assert.ok(accepted.status < 300, JSON.stringify(accepted.body));
  assert.deepEqual((await api(baseUrl, '/v1/auth/me', agency)).body.pendingLegalDocuments, []);
  assert.equal((await api(baseUrl, '/v1/marketplace/request-templates', agency)).status, 200);
});

test('list endpoints accept optional limit and offset and advertise the next page', async (context) => {
  const { pool, baseUrl } = await startApp(context, { cache: false });
  const agency = await register(pool, baseUrl);
  for (const name of ['Alpha trip', 'Bravo trip', 'Charlie trip']) {
    await pool.query('INSERT INTO agency_request_templates (id, organization_id, name, payload) VALUES ($1, $2, $3, $4)', [randomUUID(), agency.organizationId, name, JSON.stringify({ adults: 2 })]);
  }
  const all = await api(baseUrl, '/v1/marketplace/request-templates', agency);
  assert.deepEqual(all.body.templates.map((template) => template.name), ['Alpha trip', 'Bravo trip', 'Charlie trip']);
  assert.equal(all.headers.get('x-next-offset'), null);

  const first = await api(baseUrl, '/v1/marketplace/request-templates?limit=2', agency);
  assert.deepEqual(first.body.templates.map((template) => template.name), ['Alpha trip', 'Bravo trip']);
  assert.equal(first.headers.get('x-next-offset'), '2');
  const second = await api(baseUrl, '/v1/marketplace/request-templates?limit=2&offset=2', agency);
  assert.deepEqual(second.body.templates.map((template) => template.name), ['Charlie trip']);
  assert.equal(second.headers.get('x-next-offset'), null);

  const invalid = await api(baseUrl, '/v1/marketplace/request-templates?limit=abc&offset=-1', agency);
  assert.equal(invalid.status, 200);
  assert.equal(invalid.body.templates.length, 3);
  for (const path of ['/v1/marketplace/requests?limit=1', '/v1/marketplace/offers?limit=1']) {
    const response = await api(baseUrl, path, agency);
    assert.equal(response.status, 200, path);
  }

  assert.deepEqual(listWindow({}), { limit: 500, offset: 0 });
  assert.deepEqual(listWindow({ limit: '5000', offset: '999999999' }), { limit: 1000, offset: 100000 });
  assert.deepEqual(listWindow({ limit: '0' }), { limit: 500, offset: 0 });
});

test('JSON responses are compressed above the threshold, except sign-in and account responses', async (context) => {
  const { pool, baseUrl } = await startApp(context, { cache: false });
  const agency = await register(pool, baseUrl);
  const reference = await api(baseUrl, '/v1/reference-data', agency, { headers: { 'accept-encoding': 'br, gzip' } });
  assert.equal(reference.status, 200);
  assert.equal(reference.headers.get('content-encoding'), 'br');
  assert.ok(Array.isArray(reference.body.countries));
  const gzip = await api(baseUrl, '/v1/reference-data/countries', null, { headers: { 'accept-encoding': 'gzip' } });
  assert.equal(gzip.headers.get('content-encoding'), 'gzip');
  const me = await api(baseUrl, '/v1/auth/me', agency, { headers: { 'accept-encoding': 'br, gzip' } });
  assert.equal(me.headers.get('content-encoding'), null);
  const small = await api(baseUrl, '/v1/health/live', null, { headers: { 'accept-encoding': 'br, gzip' } });
  assert.equal(small.headers.get('content-encoding'), null);
});

test('transient database failures answer 503 with Retry-After and no database details', async (context) => {
  const secret = randomUUID();
  const pool = { query: async () => { throw Object.assign(new Error(`canceling statement due to statement timeout ${secret}`), { code: '57014' }); } };
  const server = createApp({ pool, logger: quietLogger }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  context.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/v1/auth/me`, { headers: { cookie: `lead_exchange_session=${randomUUID()}` } });
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('retry-after'), '5');
  const text = await response.text();
  assert.equal(text.includes(secret), false);
  assert.equal(JSON.parse(text).error.code, 'SERVICE_UNAVAILABLE');

  assert.equal(isTransientDatabaseError({ code: '08006' }), true);
  assert.equal(isTransientDatabaseError(new Error('timeout exceeded when trying to connect')), true);
  assert.equal(isTransientDatabaseError({ code: '23505' }), false);
  assert.equal(isTransientDatabaseError(new Error('boom')), false);
});

test('API pool options have production-safe defaults and validate overrides', () => {
  assert.deepEqual(apiPoolOptions({}), {
    max: 10, idleTimeoutMillis: 30000, connectionTimeoutMillis: 5000, keepAlive: true, application_name: 'voyagehub-api',
    statement_timeout: 15000, idle_in_transaction_session_timeout: 30000,
  });
  const tuned = apiPoolOptions({ DB_POOL_MAX: '25', DB_STATEMENT_TIMEOUT_MS: '0' });
  assert.equal(tuned.max, 25);
  assert.equal('statement_timeout' in tuned, false);
  assert.throws(() => apiPoolOptions({ DB_POOL_MAX: '0' }), /DB_POOL_MAX/);
});
