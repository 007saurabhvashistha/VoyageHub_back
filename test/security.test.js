import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import bcrypt from 'bcryptjs';
import { generate } from 'otplib';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { EmbeddedPostgresPool } from '../src/db/embeddedPool.js';
import { anonymizeUser } from '../src/services/accountLifecycle.js';
import { sellerRequestDto } from '../src/services/marketplaceRequests.js';
import { createLogger } from '../src/utils/logger.js';

const migrationNames = (await readdir(fileURLToPath(new URL('../db/migrations/', import.meta.url)))).filter((name) => name.endsWith('.sql')).sort();
const migrations = await Promise.all(migrationNames.map((name) => readFile(fileURLToPath(new URL(`../db/migrations/${name}`, import.meta.url)), 'utf8')));
const mfaEncryptionKey = randomBytes(32);

async function startApp(context) {
  const database = new PGlite();
  await database.waitReady;
  const pool = new EmbeddedPostgresPool(database);
  for (const migration of migrations) await pool.exec(migration);
  const server = createApp({
    pool, secureCookies: false, emailDelivery: async () => {}, tokenEncryptionKey: randomBytes(32), mfaEncryptionKey,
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

test('MFA enrollment answers a wrong code with 400 instead of a server error', async (context) => {
  const { baseUrl } = await startApp(context);
  const account = await registerAgency(baseUrl);
  const session = await login(baseUrl, account.email, account.password);
  const headers = { ...json, cookie: session.cookie, 'x-csrf-token': session.csrfToken };

  const expired = await fetch(`${baseUrl}/v1/auth/mfa/enrollment/confirm`, { method: 'POST', headers, body: JSON.stringify({ code: '123456' }) });
  assert.equal(expired.status, 404);
  assert.equal((await expired.json()).error.code, 'MFA_ENROLLMENT_EXPIRED');

  const started = await fetch(`${baseUrl}/v1/auth/mfa/enrollment/start`, { method: 'POST', headers, body: '{}' });
  assert.equal(started.status, 201);
  const { secret } = await started.json();
  const valid = await generate({ secret });
  const wrong = String((Number(valid) + 1) % 1000000).padStart(6, '0');
  const rejected = await fetch(`${baseUrl}/v1/auth/mfa/enrollment/confirm`, { method: 'POST', headers, body: JSON.stringify({ code: wrong }) });
  assert.equal(rejected.status, 400);
  assert.equal((await rejected.json()).error.code, 'MFA_CODE_INVALID');

  const restarted = await fetch(`${baseUrl}/v1/auth/mfa/enrollment/confirm`, { method: 'POST', headers, body: JSON.stringify({ code: valid }) });
  assert.equal(restarted.status, 200);
  const again = await fetch(`${baseUrl}/v1/auth/mfa/enrollment/start`, { method: 'POST', headers, body: '{}' });
  assert.equal(again.status, 409);
  assert.equal((await again.json()).error.code, 'MFA_ALREADY_ENABLED');
});

test('login spends password-hashing time for unknown emails so response time does not reveal accounts', async (context) => {
  const { baseUrl } = await startApp(context);
  const account = await registerAgency(baseUrl);
  const timeLogin = async (email) => {
    const started = process.hrtime.bigint();
    const response = await fetch(`${baseUrl}/v1/auth/login`, { method: 'POST', headers: json, body: JSON.stringify({ email, password: 'not-the-password', business_type: 'agency' }) });
    assert.equal(response.status, 401);
    return Number(process.hrtime.bigint() - started) / 1e6;
  };
  const knownMs = await timeLogin(account.email);
  const unknownMs = await timeLogin(`nobody-${randomUUID()}@example.test`);
  // bcrypt at work factor 12 dominates a real-account check; an unknown email must cost about the same.
  assert.ok(unknownMs >= knownMs * 0.5, `unknown email answered in ${unknownMs.toFixed(0)} ms vs ${knownMs.toFixed(0)} ms for a real account`);
});

test('view-only members cannot rate bookings, open disputes or add dispute evidence', async (context) => {
  const { pool, baseUrl } = await startApp(context);
  const owner = await registerAgency(baseUrl);
  const viewerEmail = `viewer-${randomUUID()}@example.test`;
  const viewerPassword = randomUUID();
  const viewerId = randomUUID();
  await pool.query('INSERT INTO users (id, full_name, email, password_hash, email_verified_at) VALUES ($1, $2, $3, $4, NOW())', [viewerId, 'Vik Viewer', viewerEmail, await bcrypt.hash(viewerPassword, 4)]);
  await pool.query("INSERT INTO organization_memberships (id, organization_id, user_id, access_role) VALUES ($1, $2, $3, 'viewer')", [randomUUID(), owner.organization.id, viewerId]);
  const session = await login(baseUrl, viewerEmail, viewerPassword);
  const headers = { ...json, cookie: session.cookie, 'x-csrf-token': session.csrfToken };

  const attempts = [
    [`/v1/trust/bookings/${randomUUID()}/reviews`, { rating: 5 }],
    [`/v1/trust/bookings/${randomUUID()}/disputes`, { category: 'service', summary: 'The transfer never arrived at the airport.' }],
    [`/v1/trust/disputes/${randomUUID()}/evidence`, { evidence: 'Photo of the closed hotel reception desk.' }],
  ];
  for (const [path, body] of attempts) {
    const response = await fetch(`${baseUrl}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
    assert.equal(response.status, 403, path);
    assert.equal((await response.json()).error.code, 'PERMISSION_DENIED', path);
  }
});

test('sellers do not receive the agency CRM reference or import metadata of a request', () => {
  const dto = sellerRequestDto({ id: randomUUID(), request_code: 'RQ-1', adults: 2, children: 0, infants: 0, external_reference: 'CRM-LEAD-991', imported_at: new Date().toISOString() }, 3);
  assert.equal(dto.externalReference, undefined);
  assert.equal(dto.importedAt, undefined);
  assert.equal(JSON.stringify(dto).includes('CRM-LEAD-991'), false);
});

test('account anonymization erases the WhatsApp number and alert choices', async (context) => {
  const { pool } = await startApp(context);
  const userId = randomUUID();
  await pool.query("INSERT INTO users (id, full_name, email, password_hash, email_verified_at) VALUES ($1, 'Priya', $2, 'x', NOW())", [userId, `p-${userId}@example.test`]);
  await pool.query(
    `INSERT INTO user_whatsapp_contacts (user_id, phone_e164, status, consent_at, verified_at, created_at, updated_at)
     VALUES ($1, '+919876543210', 'verified', NOW(), NOW(), NOW(), NOW())`,
    [userId],
  );
  await pool.query("INSERT INTO user_whatsapp_alert_types (user_id, event_type) VALUES ($1, 'request_message')", [userId]);
  assert.equal(await anonymizeUser(pool, userId), true);
  assert.equal((await pool.query('SELECT 1 FROM user_whatsapp_contacts WHERE user_id = $1', [userId])).rowCount, 0);
  assert.equal((await pool.query('SELECT 1 FROM user_whatsapp_alert_types WHERE user_id = $1', [userId])).rowCount, 0);
});
