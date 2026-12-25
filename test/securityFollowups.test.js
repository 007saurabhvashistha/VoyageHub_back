import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { EmbeddedPostgresPool } from '../src/db/embeddedPool.js';
import { createLogger } from '../src/utils/logger.js';
import { config } from '../src/config/index.js';

const migrationNames = (await readdir(fileURLToPath(new URL('../db/migrations/', import.meta.url)))).filter((name) => name.endsWith('.sql')).sort();
const migrations = await Promise.all(migrationNames.map((name) => readFile(fileURLToPath(new URL(`../db/migrations/${name}`, import.meta.url)), 'utf8')));

async function startApp(context) {
  const database = new PGlite();
  await database.waitReady;
  const pool = new EmbeddedPostgresPool(database);
  for (const migration of migrations) await pool.exec(migration);
  const server = createApp({
    pool, secureCookies: false, emailDelivery: async () => {}, tokenEncryptionKey: randomBytes(32), mfaEncryptionKey: randomBytes(32),
    emailVerificationRequired: false, logger: createLogger({ level: 'silent' }),
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  context.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await pool.end();
  });
  return { pool, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

const json = { 'content-type': 'application/json' };

async function registerAgency(baseUrl, email = `owner-${randomUUID()}@example.test`) {
  const password = randomUUID();
  const response = await fetch(`${baseUrl}/v1/auth/register`, {
    method: 'POST', headers: json,
    body: JSON.stringify({ full_name: 'Asha Rao', organization_name: 'Lotus Travel', email, country_code: 'IN', business_type: 'agency', password }),
  });
  assert.equal(response.status, 201);
  return { ...(await response.json()), email, password };
}

async function login(baseUrl, email, password) {
  const response = await fetch(`${baseUrl}/v1/auth/login`, { method: 'POST', headers: json, body: JSON.stringify({ email, password, business_type: 'agency' }) });
  assert.equal(response.status, 200);
  const body = await response.json();
  return { cookie: response.headers.get('set-cookie').split(';')[0], csrfToken: body.csrfToken };
}

function authHeaders(session) {
  return { ...json, cookie: session.cookie, 'x-csrf-token': session.csrfToken };
}

test('malformed UUID path parameters answer 400 instead of a server error', async (context) => {
  const { baseUrl } = await startApp(context);
  const account = await registerAgency(baseUrl);
  const session = await login(baseUrl, account.email, account.password);
  const headers = authHeaders(session);
  const attempts = [
    ['GET', '/v1/marketplace/offers/not-a-uuid'],
    ['GET', '/v1/marketplace/awards/not-a-uuid'],
    ['POST', '/v1/notifications/not-a-uuid/read'],
  ];
  for (const [method, path] of attempts) {
    const response = await fetch(`${baseUrl}${path}`, { method, headers, ...(method === 'POST' ? { body: '{}' } : {}) });
    assert.equal(response.status, 400, path);
    const body = await response.json();
    assert.equal(body.error.code, 'VALIDATION_ERROR', path);
    assert.equal(/invalid input syntax|uuid:/i.test(body.error.message), false, 'the database message is not leaked');
  }
});

test('reports reject date ranges longer than a year', async (context) => {
  const { baseUrl } = await startApp(context);
  const account = await registerAgency(baseUrl);
  const session = await login(baseUrl, account.email, account.password);
  const tooLong = await fetch(`${baseUrl}/v1/reports/agency?from=2024-01-01&to=2025-06-01`, { headers: authHeaders(session) });
  assert.equal(tooLong.status, 400);
  assert.equal((await tooLong.json()).error.code, 'VALIDATION_ERROR');
  const year = await fetch(`${baseUrl}/v1/reports/agency?from=2024-01-01&to=2024-12-31`, { headers: authHeaders(session) });
  assert.equal(year.status, 200);
});

test('reports are rate limited per user', async (context) => {
  const { baseUrl } = await startApp(context);
  const account = await registerAgency(baseUrl);
  const session = await login(baseUrl, account.email, account.password);
  let last;
  for (let attempt = 0; attempt <= config.rateLimits.reportsRead.limit; attempt += 1) {
    last = await fetch(`${baseUrl}/v1/reports/agency`, { headers: authHeaders(session) });
    if (last.status === 429) break;
  }
  assert.equal(last.status, 429);
  assert.equal((await last.json()).error.code, 'RATE_LIMITED');
});

test('an organization cannot save more request templates than the cap', async (context) => {
  const { pool, baseUrl } = await startApp(context);
  const account = await registerAgency(baseUrl);
  const session = await login(baseUrl, account.email, account.password);
  await pool.query(
    `INSERT INTO agency_request_templates (id, organization_id, name, payload)
     SELECT gen_random_uuid(), $1, 'Template ' || index, '{}'::jsonb FROM generate_series(1, $2::int) AS index`,
    [account.organization.id, config.marketplaceCaps.requestTemplates],
  );
  const response = await fetch(`${baseUrl}/v1/marketplace/request-templates`, {
    method: 'POST', headers: authHeaders(session), body: JSON.stringify({ name: 'One too many', source_request_id: randomUUID() }),
  });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error.code, 'REQUEST_TEMPLATE_LIMIT_REACHED');
});

test('changing the password while signed in requires the current password and revokes other sessions', async (context) => {
  const { pool, baseUrl } = await startApp(context);
  const account = await registerAgency(baseUrl);
  const current = await login(baseUrl, account.email, account.password);
  const other = await login(baseUrl, account.email, account.password);

  const noCsrf = await fetch(`${baseUrl}/v1/auth/password`, {
    method: 'POST', headers: { ...json, cookie: current.cookie }, body: JSON.stringify({ current_password: account.password, new_password: 'a-brand-new-password' }),
  });
  assert.equal(noCsrf.status, 403);

  const wrong = await fetch(`${baseUrl}/v1/auth/password`, {
    method: 'POST', headers: authHeaders(current), body: JSON.stringify({ current_password: 'not-the-password', new_password: 'a-brand-new-password' }),
  });
  assert.equal(wrong.status, 401);
  assert.equal((await wrong.json()).error.code, 'INVALID_PASSWORD');

  const weak = await fetch(`${baseUrl}/v1/auth/password`, {
    method: 'POST', headers: authHeaders(current), body: JSON.stringify({ current_password: account.password, new_password: 'short' }),
  });
  assert.equal(weak.status, 400);
  assert.equal((await weak.json()).error.code, 'VALIDATION_ERROR');

  const newPassword = 'a-brand-new-password';
  const changed = await fetch(`${baseUrl}/v1/auth/password`, {
    method: 'POST', headers: authHeaders(current), body: JSON.stringify({ current_password: account.password, new_password: newPassword }),
  });
  assert.equal(changed.status, 200);
  assert.equal((await changed.json()).otherSessionsRevoked, 1);

  const currentStillWorks = await fetch(`${baseUrl}/v1/auth/me`, { headers: { cookie: current.cookie } });
  assert.equal(currentStillWorks.status, 200);
  const otherRevoked = await fetch(`${baseUrl}/v1/auth/me`, { headers: { cookie: other.cookie } });
  assert.equal(otherRevoked.status, 401);

  const oldLogin = await fetch(`${baseUrl}/v1/auth/login`, { method: 'POST', headers: json, body: JSON.stringify({ email: account.email, password: account.password, business_type: 'agency' }) });
  assert.equal(oldLogin.status, 401);
  await login(baseUrl, account.email, newPassword);

  const audit = await pool.query("SELECT 1 FROM organization_audit_events WHERE action = 'auth.password_changed' AND target_user_id = $1", [account.user.id]);
  assert.equal(audit.rowCount, 1);
});
