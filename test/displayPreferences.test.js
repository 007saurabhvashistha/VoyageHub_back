import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { createApp } from '../src/app.js';
import { EmbeddedPostgresPool } from '../src/db/embeddedPool.js';

const migrationDirectory = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const migrations = await Promise.all((await readdir(migrationDirectory)).filter((name) => name.endsWith('.sql')).sort()
  .map((name) => readFile(`${migrationDirectory}${name}`, 'utf8')));
const testPassword = randomUUID();

// Hermetic rate provider: only EUR->INR and USD->INR are known.
const knownRates = { 'EUR:INR': 90.5, 'USD:INR': 83.25 };
async function fakeRateFetch(url) {
  const base = url.searchParams.get('base');
  const quote = url.searchParams.get('quotes');
  const rate = knownRates[`${base}:${quote}`];
  if (!rate) throw new Error('rate provider offline in tests');
  return new Response(JSON.stringify([{ date: '2026-12-24', base, quote, rate }]), { status: 200, headers: { 'content-type': 'application/json' } });
}

async function startApp(context) {
  const database = new PGlite();
  await database.waitReady;
  const pool = new EmbeddedPostgresPool(database);
  for (const migration of migrations) await pool.exec(migration);
  const server = createApp({ pool, secureCookies: false, tokenEncryptionKey: randomBytes(32), mfaEncryptionKey: randomBytes(32), emailDelivery: async () => {}, comparisonRateFetch: fakeRateFetch }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  context.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await pool.end();
  });
  return { pool, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

let accountCounter = 0;
async function registerAgency(baseUrl, pool) {
  accountCounter += 1;
  const email = `display-currency-${accountCounter}@example.test`;
  const register = await fetch(`${baseUrl}/v1/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ full_name: `Display User ${accountCounter}`, organization_name: `Display Org ${accountCounter}`, email, country_code: 'IN', business_type: 'agency', password: testPassword }),
  });
  assert.equal(register.status, 201);
  const account = await register.json();
  await pool.query('UPDATE users SET email_verified_at = NOW() WHERE id = $1', [account.user.id]);
  const login = await fetch(`${baseUrl}/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: testPassword, business_type: 'agency' }),
  });
  assert.equal(login.status, 200);
  const session = await login.json();
  return { cookie: login.headers.get('set-cookie').split(';')[0], csrfToken: session.csrfToken };
}

function putDisplay(baseUrl, user, body, { csrf = true } = {}) {
  return fetch(`${baseUrl}/v1/preferences/display`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', cookie: user.cookie, ...(csrf ? { 'x-csrf-token': user.csrfToken } : {}) },
    body: JSON.stringify(body),
  });
}

test('display currency preference requires a session', async (context) => {
  const { baseUrl } = await startApp(context);
  assert.equal((await fetch(`${baseUrl}/v1/preferences/display`)).status, 401);
  assert.equal((await fetch(`${baseUrl}/v1/preferences/exchange-rates?quote=INR`)).status, 401);
  const put = await fetch(`${baseUrl}/v1/preferences/display`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ display_currency: 'USD' }) });
  assert.equal(put.status, 401);
});

test('display currency defaults to INR and is read and updated per user with CSRF and validation', async (context) => {
  const { baseUrl, pool } = await startApp(context);
  const user = await registerAgency(baseUrl, pool);
  const other = await registerAgency(baseUrl, pool);

  const initial = await fetch(`${baseUrl}/v1/preferences/display`, { headers: { cookie: user.cookie } });
  assert.equal(initial.status, 200);
  const initialBody = await initial.json();
  assert.equal(initialBody.preferences.displayCurrency, 'INR');
  assert.equal(initialBody.preferences.updatedAt, null);
  for (const code of ['INR', 'USD', 'EUR', 'GBP', 'AED']) assert.ok(initialBody.supportedCurrencies.includes(code));

  assert.equal((await putDisplay(baseUrl, user, { display_currency: 'USD' }, { csrf: false })).status, 403);

  for (const body of [{ display_currency: 'XYZ' }, { display_currency: 'BHD' }, { display_currency: 12 }, {}, { display_currency: 'USD', extra: true }]) {
    const invalid = await putDisplay(baseUrl, user, body);
    assert.equal(invalid.status, 400, JSON.stringify(body));
    assert.equal((await invalid.json()).error.code, 'VALIDATION_ERROR');
  }

  const saved = await putDisplay(baseUrl, user, { display_currency: 'eur' });
  assert.equal(saved.status, 200);
  const savedBody = await saved.json();
  assert.equal(savedBody.preferences.displayCurrency, 'EUR');
  assert.ok(savedBody.preferences.updatedAt);

  const updated = await putDisplay(baseUrl, user, { display_currency: 'AED' });
  assert.equal((await updated.json()).preferences.displayCurrency, 'AED');
  const reread = await (await fetch(`${baseUrl}/v1/preferences/display`, { headers: { cookie: user.cookie } })).json();
  assert.equal(reread.preferences.displayCurrency, 'AED');

  const otherRead = await (await fetch(`${baseUrl}/v1/preferences/display`, { headers: { cookie: other.cookie } })).json();
  assert.equal(otherRead.preferences.displayCurrency, 'INR');
});

test('exchange rates endpoint returns timestamped rates into the display currency and skips unknown pairs', async (context) => {
  const { baseUrl, pool } = await startApp(context);
  const user = await registerAgency(baseUrl, pool);

  const invalid = await fetch(`${baseUrl}/v1/preferences/exchange-rates?quote=XYZ`, { headers: { cookie: user.cookie } });
  assert.equal(invalid.status, 400);

  const response = await fetch(`${baseUrl}/v1/preferences/exchange-rates?quote=inr`, { headers: { cookie: user.cookie } });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.quoteCurrency, 'INR');
  const byBase = new Map(body.rates.map((rate) => [rate.baseCurrency, rate]));
  assert.equal(byBase.get('EUR').rate, 90.5);
  assert.equal(byBase.get('EUR').rateDate, '2026-12-24');
  assert.ok(byBase.get('EUR').fetchedAt);
  assert.equal(byBase.get('USD').rate, 83.25);
  assert.equal(byBase.has('GBP'), false);
  assert.equal(byBase.has('INR'), false);
});
