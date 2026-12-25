import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config/index.js';
import { EmbeddedPostgresPool } from '../src/db/embeddedPool.js';
import { createSendRateLimiter, processWhatsAppOutbox } from '../src/jobs/whatsappOutbox.js';
import { loadWhatsAppConfig } from '../src/services/whatsapp/config.js';
import { whatsappHealth } from '../src/services/whatsapp/health.js';
import { maskPhone, normalizeWhatsAppNumber } from '../src/services/whatsapp/phone.js';
import {
  classifyMetaError, classifyWasenderError, createWhatsAppClient, metaMessageBody, WhatsAppDeliveryError,
} from '../src/services/whatsapp/providers.js';
import {
  isStopMessage, parseMetaEvents, parseWasenderEvents, verifyMetaSignature, verifyMetaSubscription, verifyWasenderSignature,
} from '../src/services/whatsapp/webhooks.js';
import { createLogger } from '../src/utils/logger.js';

const migrationDirectory = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const migrations = await Promise.all((await readdir(migrationDirectory)).filter((name) => name.endsWith('.sql')).sort()
  .map((name) => readFile(`${migrationDirectory}${name}`, 'utf8')));
const testPassword = randomUUID();
const META_TOKEN = `meta-token-${randomUUID()}`;
const APP_SECRET = `app-secret-${randomUUID()}`;
const VERIFY_TOKEN = `verify-${randomUUID()}`;
const WASENDER_KEY = `wasender-key-${randomUUID()}`;
const WASENDER_SECRET = `wasender-secret-${randomUUID()}`;

const metaEnv = {
  NODE_ENV: 'test',
  WHATSAPP_PROVIDER: 'meta',
  META_WHATSAPP_TOKEN: META_TOKEN,
  META_WHATSAPP_PHONE_NUMBER_ID: '106540352242922',
  META_APP_SECRET: APP_SECRET,
  META_WEBHOOK_VERIFY_TOKEN: VERIFY_TOKEN,
  META_WHATSAPP_VERIFICATION_TEMPLATE: 'voyagehub_verification',
  META_WHATSAPP_TEMPLATE_MAP: JSON.stringify({ offer_submitted: { name: 'voyagehub_new_offer', params: ['link'] } }),
  WASENDER_WEBHOOK_SECRET: WASENDER_SECRET,
  APP_BASE_URL: 'https://app.example.test',
};

function jsonResponse(status, body, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

// Records every provider request; never touches the network.
function mockFetch(handler = () => jsonResponse(200, { messaging_product: 'whatsapp', messages: [{ id: `wamid.${randomUUID()}` }] })) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    const call = { url: String(url), headers: options.headers, body: JSON.parse(options.body) };
    calls.push(call);
    return handler(call, calls.length);
  };
  return { calls, fetchImpl };
}

async function startApp(context, { env = metaEnv, fetchImpl } = {}) {
  const database = new PGlite();
  await database.waitReady;
  const pool = new EmbeddedPostgresPool(database);
  for (const migration of migrations) await pool.exec(migration);
  const settings = loadWhatsAppConfig(env);
  const client = createWhatsAppClient(settings, { fetchImpl, log: () => {} });
  const lines = [];
  const logger = createLogger({ level: 'debug', write: (line) => lines.push(line) });
  const server = createApp({ pool, secureCookies: false, tokenEncryptionKey: randomBytes(32), mfaEncryptionKey: randomBytes(32), emailDelivery: async () => {}, whatsapp: { settings, client }, logger }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  context.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await pool.end();
  });
  return { pool, settings, client, lines, logger, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

let accountCounter = 0;
async function registerAgency(baseUrl, pool) {
  accountCounter += 1;
  const email = `whatsapp-${accountCounter}-${randomUUID().slice(0, 8)}@example.test`;
  const register = await fetch(`${baseUrl}/v1/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ full_name: `WhatsApp User ${accountCounter}`, organization_name: `WhatsApp Org ${accountCounter}`, email, country_code: 'IN', business_type: 'agency', password: testPassword }),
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
  return { userId: account.user.id, organizationId: account.organization.id, cookie: login.headers.get('set-cookie').split(';')[0], csrfToken: session.csrfToken };
}

function call(baseUrl, user, method, path, body) {
  return fetch(`${baseUrl}/v1/whatsapp${path}`, {
    method,
    headers: { 'content-type': 'application/json', cookie: user.cookie, 'x-csrf-token': user.csrfToken },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

function sentCode(fetchCall) {
  return fetchCall.body.template.components[0].parameters[0].text;
}

function signMeta(body, secret = APP_SECRET) {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
}

async function createNotification(pool, organizationId, eventType = 'offer_submitted') {
  const id = randomUUID();
  await pool.query(
    'INSERT INTO notifications (id, organization_id, event_type, title, message, data) VALUES ($1, $2, $3, $4, $5, $6)',
    [id, organizationId, eventType, 'Offer from Example DMC', 'Guest Jane Doe +91 98765 43210', {}],
  );
  return id;
}

async function optIn(baseUrl, user, calls, phone = '98765 43210') {
  const started = await call(baseUrl, user, 'POST', '/contact', { phone, consent: true });
  assert.equal(started.status, 201, await started.clone().text());
  const verified = await call(baseUrl, user, 'POST', '/verify', { code: sentCode(calls.at(-1)) });
  assert.equal(verified.status, 200);
  return verified.json();
}

test('phone numbers are normalized to E.164 (Indian numbers without country code) and masked', () => {
  for (const input of ['9876543210', '98765 43210', '098765-43210', '919876543210', '+91 98765 43210', '0091 9876543210', '(+91) 98765.43210']) {
    assert.equal(normalizeWhatsAppNumber(input), '+919876543210', input);
  }
  assert.equal(normalizeWhatsAppNumber('+1 415 555 2671'), '+14155552671');
  assert.equal(normalizeWhatsAppNumber('+44 7911 123456'), '+447911123456');
  for (const input of ['12345', '5876543210', '+91 5876543210', '+0123456789', 'abc9876543210', '+91 98765 4321', '4155552671', '', null, '9'.repeat(40), '+1+2345678901']) {
    assert.equal(normalizeWhatsAppNumber(input), null, String(input));
  }
  assert.equal(maskPhone('+919876543210'), '+91******3210');
  assert.equal(maskPhone('+14155552671'), '+1******2671');
  assert.equal(maskPhone(undefined), '[redacted]');
});

test('provider config: console refused in production, required credentials enforced, secrets kept out of status', () => {
  assert.throws(() => loadConfig({ NODE_ENV: 'production', WHATSAPP_PROVIDER: 'console' }), /WHATSAPP_PROVIDER=console/);
  assert.throws(() => loadWhatsAppConfig({ NODE_ENV: 'production', WHATSAPP_PROVIDER: 'console' }), /development only/);
  assert.equal(loadWhatsAppConfig({ NODE_ENV: 'development', WHATSAPP_PROVIDER: 'console' }).provider, 'console');
  assert.equal(loadWhatsAppConfig({}).provider, 'disabled');
  assert.throws(() => loadWhatsAppConfig({ WHATSAPP_PROVIDER: 'sms' }), /WHATSAPP_PROVIDER must be/);
  assert.throws(() => loadWhatsAppConfig({ WHATSAPP_PROVIDER: 'wasender' }), /WASENDER_API_KEY/);
  assert.throws(() => loadWhatsAppConfig({ NODE_ENV: 'production', WHATSAPP_PROVIDER: 'wasender', WASENDER_API_KEY: WASENDER_KEY }), /WASENDER_WEBHOOK_SECRET/);
  assert.throws(() => loadWhatsAppConfig({ WHATSAPP_PROVIDER: 'meta', META_WHATSAPP_TOKEN: META_TOKEN }), /META_WHATSAPP_PHONE_NUMBER_ID.*META_WHATSAPP_VERIFICATION_TEMPLATE/);
  assert.throws(() => loadWhatsAppConfig({ ...metaEnv, NODE_ENV: 'production', META_APP_SECRET: '' }), /META_APP_SECRET/);
  assert.throws(() => loadWhatsAppConfig({ ...metaEnv, META_WHATSAPP_TEMPLATE_MAP: '{"not_a_type":"x"}' }), /unknown notification type/);
  assert.throws(() => loadWhatsAppConfig({ ...metaEnv, WASENDER_API_BASE_URL: 'http://insecure.example' }), /HTTPS/);
  const error = (() => { try { loadWhatsAppConfig({ WHATSAPP_PROVIDER: 'meta', META_WHATSAPP_TOKEN: META_TOKEN }); } catch (caught) { return caught; } })();
  assert.ok(!error.message.includes(META_TOKEN));
});

test('Meta Cloud API requests use the Graph messages endpoint, bearer auth and approved templates', async () => {
  const settings = loadWhatsAppConfig(metaEnv);
  const { calls, fetchImpl } = mockFetch(() => jsonResponse(200, { messaging_product: 'whatsapp', contacts: [{ input: '919876543210', wa_id: '919876543210' }], messages: [{ id: 'wamid.ABC', message_status: 'accepted' }] }));
  const client = createWhatsAppClient(settings, { fetchImpl });
  assert.equal(client.name, 'meta');

  const verification = await client.send({ kind: 'verification', to: '+919876543210', code: '123456' });
  assert.equal(verification.providerMessageId, 'wamid.ABC');
  assert.equal(calls[0].url, 'https://graph.facebook.com/v23.0/106540352242922/messages');
  assert.equal(calls[0].headers.authorization, `Bearer ${META_TOKEN}`);
  assert.deepEqual(calls[0].body, {
    messaging_product: 'whatsapp', recipient_type: 'individual', to: '919876543210', type: 'template',
    template: {
      name: 'voyagehub_verification', language: { code: 'en' },
      components: [
        { type: 'body', parameters: [{ type: 'text', text: '123456' }] },
        { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: '123456' }] },
      ],
    },
  });

  await client.send({ kind: 'alert', to: '+919876543210', eventType: 'offer_revised', label: 'Offer revised', link: 'https://app.example.test/workspace' });
  assert.deepEqual(calls[1].body.template, {
    name: 'voyagehub_alert', language: { code: 'en' },
    components: [{ type: 'body', parameters: [{ type: 'text', text: 'Offer revised' }, { type: 'text', text: 'https://app.example.test/workspace' }] }],
  });
  // Per-type template mapping with its own parameter list.
  const mapped = metaMessageBody(settings, { kind: 'alert', to: '+919876543210', eventType: 'offer_submitted', label: 'New offer received', link: 'https://app.example.test/workspace' });
  assert.deepEqual(mapped.template, { name: 'voyagehub_new_offer', language: { code: 'en' }, components: [{ type: 'body', parameters: [{ type: 'text', text: 'https://app.example.test/workspace' }] }] });
});

test('WasenderAPI requests send plain text to /api/send-message with the session API key', async () => {
  const settings = loadWhatsAppConfig({ WHATSAPP_PROVIDER: 'wasender', WASENDER_API_KEY: WASENDER_KEY, APP_BASE_URL: 'https://app.example.test' });
  const { calls, fetchImpl } = mockFetch(() => jsonResponse(200, { success: true, data: { msgId: 100000, jid: '+919876543210', status: 'in_progress' } }));
  const client = createWhatsAppClient(settings, { fetchImpl });
  const result = await client.send({ kind: 'alert', to: '+919876543210', eventType: 'offer_submitted', label: 'New offer received', link: 'https://app.example.test/workspace' });
  assert.equal(result.providerMessageId, '100000');
  assert.equal(calls[0].url, 'https://www.wasenderapi.com/api/send-message');
  assert.equal(calls[0].headers.authorization, `Bearer ${WASENDER_KEY}`);
  assert.equal(calls[0].body.to, '+919876543210');
  assert.match(calls[0].body.text, /New offer received/);
  assert.match(calls[0].body.text, /https:\/\/app\.example\.test\/workspace/);
  assert.match(calls[0].body.text, /Reply STOP/);
  await client.send({ kind: 'verification', to: '+919876543210', code: '654321' });
  assert.match(calls[1].body.text, /^654321 is your VoyageHub WhatsApp verification code/);
  assert.equal(settings.maxPerMinute, 10);
});

test('delivery errors: 429, 5xx, network and throttling codes retry; validation, auth and recipient errors do not', async () => {
  const headers = new Headers({ 'retry-after': '7' });
  const throttled = classifyMetaError(400, { error: { code: 130429, message: '(#130429) Rate limit hit' } }, headers);
  assert.equal(throttled.retryable, true);
  assert.equal(throttled.code, 'meta_130429');
  assert.equal(throttled.retryAfterMs, 7000);
  for (const code of [4, 80007, 131000, 131016, 131056]) assert.equal(classifyMetaError(400, { error: { code } }).retryable, true, String(code));
  for (const code of [131026, 132001, 131008, 131047, 131051, 368]) assert.equal(classifyMetaError(400, { error: { code } }).retryable, false, String(code));
  assert.equal(classifyMetaError(401, { error: { code: 190 } }).code, 'provider_auth_failed');
  assert.equal(classifyMetaError(500, null).retryable, true);
  assert.equal(classifyMetaError(429, null).retryable, true);
  assert.equal(classifyMetaError(400, null).retryable, false);

  const trial = classifyWasenderError(429, { message: 'You are on a free trial. You can only send 1 message every 1 minute.', retry_after: 60 });
  assert.equal(trial.retryable, true);
  assert.equal(trial.retryAfterMs, 60000);
  assert.equal(classifyWasenderError(503, { message: 'down' }).retryable, true);
  assert.equal(classifyWasenderError(422, { message: 'The to field is required.', errors: { to: ['required'] } }).retryable, false);
  assert.equal(classifyWasenderError(401, { success: false, message: 'Invalid API key' }).code, 'provider_auth_failed');
  assert.equal(classifyWasenderError(400, { message: 'Session is not Connected' }).retryable, true);

  const settings = loadWhatsAppConfig(metaEnv);
  const offline = createWhatsAppClient(settings, { fetchImpl: async () => { throw new TypeError('fetch failed'); } });
  await assert.rejects(offline.send({ kind: 'verification', to: '+919876543210', code: '111111' }), (error) => error instanceof WhatsAppDeliveryError && error.retryable && error.code === 'provider_unavailable');
});

test('webhook signatures: Meta HMAC-SHA256 and subscription challenge, WasenderAPI shared secret', () => {
  const body = Buffer.from(JSON.stringify({ object: 'whatsapp_business_account', entry: [] }));
  assert.equal(verifyMetaSignature(body, signMeta(body), APP_SECRET), true);
  assert.equal(verifyMetaSignature(body, signMeta(body, 'wrong-secret'), APP_SECRET), false);
  assert.equal(verifyMetaSignature(Buffer.from(`${body} `), signMeta(body), APP_SECRET), false);
  assert.equal(verifyMetaSignature(body, undefined, APP_SECRET), false);
  assert.equal(verifyMetaSignature(body, 'sha256=xyz', APP_SECRET), false);
  assert.equal(verifyMetaSignature(body, signMeta(body), ''), false);
  assert.equal(verifyMetaSubscription({ 'hub.mode': 'subscribe', 'hub.verify_token': VERIFY_TOKEN, 'hub.challenge': '1158201444' }, VERIFY_TOKEN), '1158201444');
  assert.equal(verifyMetaSubscription({ 'hub.mode': 'subscribe', 'hub.verify_token': 'nope', 'hub.challenge': '1158201444' }, VERIFY_TOKEN), null);
  assert.equal(verifyMetaSubscription({ 'hub.mode': 'unsubscribe', 'hub.verify_token': VERIFY_TOKEN, 'hub.challenge': '1' }, VERIFY_TOKEN), null);
  assert.equal(verifyWasenderSignature(WASENDER_SECRET, WASENDER_SECRET), true);
  assert.equal(verifyWasenderSignature(`${WASENDER_SECRET}x`, WASENDER_SECRET), false);
  assert.equal(verifyWasenderSignature(undefined, WASENDER_SECRET), false);
  assert.equal(verifyWasenderSignature('anything', undefined), false);

  assert.deepEqual(parseWasenderEvents({ event: 'messages.update', data: { update: { status: 3 }, key: { id: '34874643876', fromMe: true } } }), [{ type: 'status', providerMessageId: '34874643876', status: 'delivered', errorCode: null }]);
  assert.deepEqual(parseWasenderEvents({ event: 'messages.update', data: { update: { status: 1 }, key: { id: '1' } } }), []);
  assert.deepEqual(parseMetaEvents({ object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: { metadata: { phone_number_id: 'other' }, statuses: [{ id: 'wamid.X', status: 'read' }] } }] }] }, { phoneNumberId: '106540352242922' }), []);
  assert.equal(isStopMessage(' STOP '), true);
  assert.equal(isStopMessage('please stop sending offers from that DMC'), false);
});

test('opt-in: consent, one-time code verification with attempt limit, cooldown, opt-out', async (context) => {
  const { calls, fetchImpl } = mockFetch();
  const { baseUrl, pool } = await startApp(context, { fetchImpl });
  const user = await registerAgency(baseUrl, pool);

  const initial = await (await call(baseUrl, user, 'GET', '')).json();
  assert.equal(initial.available, true);
  assert.equal(initial.provider, 'meta');
  assert.equal(initial.contact, null);
  assert.ok(initial.alertTypes.some((type) => type.value === 'offer_submitted' && type.enabled === false));
  assert.ok(!initial.alertTypes.some((type) => type.value === 'request_matched'), 'seller-only alerts are not offered to agencies');

  assert.equal((await fetch(`${baseUrl}/v1/whatsapp`)).status, 401);
  const noCsrf = await fetch(`${baseUrl}/v1/whatsapp/contact`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: user.cookie }, body: JSON.stringify({ phone: '9876543210', consent: true }) });
  assert.equal(noCsrf.status, 403);
  assert.equal((await call(baseUrl, user, 'POST', '/contact', { phone: '9876543210' })).status, 400, 'consent is required');
  assert.equal((await call(baseUrl, user, 'POST', '/contact', { phone: '9876543210', consent: false })).status, 400);
  assert.equal((await call(baseUrl, user, 'POST', '/contact', { phone: '12345', consent: true })).status, 400);
  assert.equal(calls.length, 0);

  const started = await call(baseUrl, user, 'POST', '/contact', { phone: '98765 43210', consent: true });
  assert.equal(started.status, 201);
  const startedBody = await started.json();
  assert.equal(startedBody.contact.phone, '+91******3210');
  assert.equal(startedBody.contact.status, 'pending');
  assert.ok(startedBody.contact.consentAt);
  assert.ok(startedBody.contact.codeExpiresAt);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.to, '919876543210');
  const code = sentCode(calls[0]);
  assert.match(code, /^\d{6}$/);

  const stored = (await pool.query('SELECT * FROM user_whatsapp_contacts WHERE user_id = $1', [user.userId])).rows[0];
  assert.equal(stored.phone_e164, '+919876543210');
  assert.notEqual(stored.code_hash, code);
  assert.ok(!JSON.stringify(stored).includes(`"${code}"`), 'the code itself is never stored');

  const cooldown = await call(baseUrl, user, 'POST', '/contact', { phone: '98765 43210', consent: true });
  assert.equal(cooldown.status, 429);
  assert.equal((await cooldown.json()).error.code, 'WHATSAPP_CODE_COOLDOWN');
  assert.equal(calls.length, 1);

  const wrong = code === '000000' ? '111111' : '000000';
  const invalid = await call(baseUrl, user, 'POST', '/verify', { code: wrong });
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).error.code, 'WHATSAPP_CODE_INVALID');
  for (let attempt = 2; attempt < 5; attempt += 1) assert.equal((await call(baseUrl, user, 'POST', '/verify', { code: wrong })).status, 400);
  const exhausted = await call(baseUrl, user, 'POST', '/verify', { code: wrong });
  assert.equal(exhausted.status, 429);
  assert.equal((await exhausted.json()).error.code, 'WHATSAPP_CODE_ATTEMPTS_EXCEEDED');
  const afterLimit = await call(baseUrl, user, 'POST', '/verify', { code });
  assert.equal(afterLimit.status, 409, 'the right code no longer works once attempts are exhausted');

  await pool.query('UPDATE user_whatsapp_contacts SET last_code_sent_at = NOW() - INTERVAL \'2 minutes\' WHERE user_id = $1', [user.userId]);
  assert.equal((await call(baseUrl, user, 'POST', '/contact', { phone: '+91 98765 43210', consent: true })).status, 201);
  await pool.query("UPDATE user_whatsapp_contacts SET code_expires_at = NOW() - INTERVAL '1 second' WHERE user_id = $1", [user.userId]);
  assert.equal((await call(baseUrl, user, 'POST', '/verify', { code: sentCode(calls.at(-1)) })).status, 410);

  await pool.query('UPDATE user_whatsapp_contacts SET last_code_sent_at = NOW() - INTERVAL \'2 minutes\' WHERE user_id = $1', [user.userId]);
  assert.equal((await call(baseUrl, user, 'POST', '/contact', { phone: '9876543210', consent: true })).status, 201);
  const verified = await call(baseUrl, user, 'POST', '/verify', { code: sentCode(calls.at(-1)) });
  assert.equal(verified.status, 200);
  const verifiedBody = await verified.json();
  assert.equal(verifiedBody.contact.status, 'verified');
  assert.ok(verifiedBody.contact.verifiedAt);
  assert.equal((await call(baseUrl, user, 'POST', '/contact', { phone: '9876543210', consent: true })).status, 409);

  // Hourly code limit per user.
  for (let index = 0; index < 3; index += 1) {
    await pool.query('UPDATE user_whatsapp_contacts SET last_code_sent_at = NOW() - INTERVAL \'2 minutes\' WHERE user_id = $1', [user.userId]);
    const response = await call(baseUrl, user, 'POST', '/contact', { phone: `98765 4322${index}`, consent: true });
    assert.equal(response.status, index < 2 ? 201 : 429, `request ${index}`);
  }

  const optedOut = await call(baseUrl, user, 'POST', '/opt-out', {});
  assert.equal(optedOut.status, 200);
  const optedOutBody = await optedOut.json();
  assert.equal(optedOutBody.contact.status, 'opted_out');
  assert.equal(optedOutBody.contact.optOutSource, 'user');
  assert.ok(optedOutBody.contact.optedOutAt);

  const verificationRows = await pool.query("SELECT status, provider FROM whatsapp_outbox WHERE kind = 'verification' AND recipient_user_id = $1", [user.userId]);
  assert.ok(verificationRows.rows.every((row) => row.status === 'sent' && row.provider === 'meta'));
});

test('alerts respect per-type choices and consent, deliver through the outbox and track status webhooks', async (context) => {
  const { calls, fetchImpl } = mockFetch();
  const { baseUrl, pool, client, settings } = await startApp(context, { fetchImpl });
  const user = await registerAgency(baseUrl, pool);
  const other = await registerAgency(baseUrl, pool);
  await optIn(baseUrl, user, calls);

  const invalidType = await call(baseUrl, user, 'PUT', '/alerts', { event_types: ['request_matched'] });
  assert.equal(invalidType.status, 400, 'seller-only types are rejected for agencies');
  const saved = await call(baseUrl, user, 'PUT', '/alerts', { event_types: ['offer_submitted', 'offer_submitted', 'booking_cancelled'] });
  assert.equal(saved.status, 200);
  const savedBody = await saved.json();
  assert.deepEqual(savedBody.alertTypes.filter((type) => type.enabled).map((type) => type.value).sort(), ['booking_cancelled', 'offer_submitted']);

  // Not chosen, or another organization's user without WhatsApp: no WhatsApp row.
  await createNotification(pool, user.organizationId, 'offer_withdrawn');
  await createNotification(pool, other.organizationId, 'offer_submitted');
  const notificationId = await createNotification(pool, user.organizationId, 'offer_submitted');
  await pool.query('INSERT INTO notifications (id, organization_id, event_type, title, message, data) VALUES ($1, $2, $3, $4, $5, $6)', [randomUUID(), user.organizationId, 'booking_cancelled', 't', 'm', {}]);
  const queued = await pool.query("SELECT * FROM whatsapp_outbox WHERE kind = 'alert' ORDER BY id");
  assert.equal(queued.rowCount, 2);
  assert.equal(queued.rows[0].idempotency_key, `alert:${notificationId}:${user.userId}`);

  const before = calls.length;
  const result = await processWhatsAppOutbox(pool, { client, settings });
  assert.equal(result.sent, 2);
  const alertCalls = calls.slice(before);
  assert.equal(alertCalls.length, 2);
  const offerCall = alertCalls.find((item) => item.body.template.name === 'voyagehub_new_offer');
  assert.ok(offerCall);
  const serialized = JSON.stringify(alertCalls);
  for (const sensitive of ['Jane Doe', '98765 43210', 'Example DMC']) assert.ok(!serialized.includes(sensitive), `alert must not include ${sensitive}`);
  assert.equal((await processWhatsAppOutbox(pool, { client, settings })).claimed, 0, 'idempotent: sent rows are not sent again');

  const row = (await pool.query('SELECT * FROM whatsapp_outbox WHERE notification_id = $1', [notificationId])).rows[0];
  assert.equal(row.status, 'sent');
  assert.equal(row.provider, 'meta');
  const messageId = row.provider_message_id;

  const webhook = (payload, signature) => {
    const body = JSON.stringify(payload);
    return fetch(`${baseUrl}/v1/integrations/whatsapp/meta/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', ...(signature === undefined ? { 'x-hub-signature-256': signMeta(body) } : signature ? { 'x-hub-signature-256': signature } : {}) }, body });
  };
  const statusPayload = (status, extra = {}) => ({
    object: 'whatsapp_business_account',
    entry: [{ id: '102290129340398', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { display_phone_number: '15550783881', phone_number_id: '106540352242922' }, statuses: [{ id: messageId, status, timestamp: '1751142888', recipient_id: '919876543210', ...extra }] } }] }],
  });

  assert.equal((await webhook(statusPayload('delivered'), null)).status, 401, 'unsigned requests are rejected');
  assert.equal((await webhook(statusPayload('delivered'), signMeta('{}'))).status, 401, 'wrong signatures are rejected');
  assert.equal((await pool.query('SELECT status FROM whatsapp_outbox WHERE id = $1', [row.id])).rows[0].status, 'sent');

  assert.equal((await webhook(statusPayload('delivered'))).status, 200);
  assert.equal((await webhook(statusPayload('delivered'))).status, 200, 'retries are idempotent');
  assert.equal((await webhook(statusPayload('read'))).status, 200);
  assert.equal((await webhook(statusPayload('sent'))).status, 200);
  assert.equal((await webhook(statusPayload('failed', { errors: [{ code: 131049 }] }))).status, 200);
  const tracked = (await pool.query('SELECT * FROM whatsapp_outbox WHERE id = $1', [row.id])).rows[0];
  assert.equal(tracked.status, 'read', 'statuses never move backwards');
  assert.ok(tracked.delivered_at);
  assert.ok(tracked.read_at);

  const challenge = await fetch(`${baseUrl}/v1/integrations/whatsapp/meta/webhook?hub.mode=subscribe&hub.verify_token=${encodeURIComponent(VERIFY_TOKEN)}&hub.challenge=1158201444`);
  assert.equal(challenge.status, 200);
  assert.equal(await challenge.text(), '1158201444');
  assert.equal((await fetch(`${baseUrl}/v1/integrations/whatsapp/meta/webhook?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=1`)).status, 403);

  // Inbound STOP over Meta opts the number out and cancels queued alerts.
  await createNotification(pool, user.organizationId, 'offer_submitted');
  const stopPayload = { object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: { metadata: { phone_number_id: '106540352242922' }, contacts: [{ wa_id: '919876543210' }], messages: [{ from: '919876543210', id: 'wamid.in', timestamp: '1749416383', type: 'text', text: { body: 'STOP' } }] } }] }] };
  const stop = await webhook(stopPayload);
  assert.equal(stop.status, 200);
  assert.equal((await stop.json()).optOuts, 1);
  const contact = (await pool.query('SELECT status, opt_out_source FROM user_whatsapp_contacts WHERE user_id = $1', [user.userId])).rows[0];
  assert.deepEqual(contact, { status: 'opted_out', opt_out_source: 'inbound_stop' });
  assert.equal((await pool.query("SELECT COUNT(*)::int AS count FROM whatsapp_outbox WHERE status = 'suppressed' AND last_error_code = 'recipient_opted_out'")).rows[0].count, 1);
  await createNotification(pool, user.organizationId, 'offer_submitted');
  assert.equal((await pool.query("SELECT COUNT(*)::int AS count FROM whatsapp_outbox WHERE status = 'pending'")).rows[0].count, 0, 'no alerts after opt-out');

  // WasenderAPI webhook: shared secret header.
  const wasenderBody = JSON.stringify({ event: 'messages.update', sessionId: 'x', data: { update: { status: 3 }, key: { id: '1', fromMe: true } }, timestamp: 1747775431467 });
  assert.equal((await fetch(`${baseUrl}/v1/integrations/whatsapp/wasender/webhook`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: wasenderBody })).status, 401);
  assert.equal((await fetch(`${baseUrl}/v1/integrations/whatsapp/wasender/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-webhook-signature': 'wrong' }, body: wasenderBody })).status, 401);
  assert.equal((await fetch(`${baseUrl}/v1/integrations/whatsapp/wasender/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-webhook-signature': WASENDER_SECRET }, body: wasenderBody })).status, 200);

  const health = await whatsappHealth(pool, { env: metaEnv });
  assert.equal(health.provider, 'meta');
  assert.equal(health.configured, true);
  assert.equal(health.official, true);
  assert.equal(health.statusWebhook, true);
  assert.equal(health.contacts.optedOut, 1);
  assert.ok(!JSON.stringify(health).includes(META_TOKEN) && !JSON.stringify(health).includes(APP_SECRET));
  const unconfigured = await whatsappHealth(pool, { env: { WHATSAPP_PROVIDER: 'meta' } });
  assert.equal(unconfigured.configured, false);
  assert.match(unconfigured.configError, /META_WHATSAPP_TOKEN/);
});

test('outbox retries 429/5xx/network with exponential backoff, dead-letters 4xx and exhausted retries, masks secrets in logs', async (context) => {
  let mode = 'ok';
  const { calls, fetchImpl } = mockFetch(() => {
    if (mode === 'throttled') return jsonResponse(429, { error: { code: 130429, message: 'Rate limit hit' } }, { 'retry-after': '120' });
    if (mode === 'server') return jsonResponse(503, { error: { message: 'unavailable' } });
    if (mode === 'invalid') return jsonResponse(400, { error: { code: 131026, message: 'Message undeliverable' } });
    return jsonResponse(200, { messaging_product: 'whatsapp', messages: [{ id: `wamid.${randomUUID()}` }] });
  });
  const { baseUrl, pool, client, settings, logger, lines } = await startApp(context, { fetchImpl });
  const user = await registerAgency(baseUrl, pool);
  await optIn(baseUrl, user, calls);
  assert.equal((await call(baseUrl, user, 'PUT', '/alerts', { event_types: ['offer_submitted'] })).status, 200);

  const clock = { value: new Date(Date.now() + 3600000) };
  const now = () => new Date(clock.value);
  const options = { client, settings, logger, now, random: () => 0.5 };

  const notificationId = await createNotification(pool, user.organizationId);
  mode = 'throttled';
  const first = await processWhatsAppOutbox(pool, options);
  assert.equal(first.retrying, 1);
  let row = (await pool.query('SELECT * FROM whatsapp_outbox WHERE notification_id = $1', [notificationId])).rows[0];
  assert.equal(row.status, 'retrying');
  assert.equal(row.last_error_code, 'meta_130429');
  assert.equal(new Date(row.available_at).getTime() - clock.value.getTime(), 120000, 'Retry-After wins over a shorter backoff');

  mode = 'server';
  clock.value = new Date(row.available_at);
  assert.equal((await processWhatsAppOutbox(pool, options)).retrying, 1);
  row = (await pool.query('SELECT * FROM whatsapp_outbox WHERE id = $1', [row.id])).rows[0];
  assert.equal(row.attempts, 2);
  assert.equal(new Date(row.available_at).getTime() - clock.value.getTime(), 60000, 'second attempt backs off 2x the 30s base');

  // Exhausted retries go to dead letter.
  await pool.query('UPDATE whatsapp_outbox SET attempts = $2, available_at = $3 WHERE id = $1', [row.id, settings.maxAttempts - 1, clock.value]);
  assert.equal((await processWhatsAppOutbox(pool, options)).deadLetter, 1);
  assert.equal((await pool.query('SELECT status FROM whatsapp_outbox WHERE id = $1', [row.id])).rows[0].status, 'dead_letter');

  // Validation-type errors are not retried.
  const second = await createNotification(pool, user.organizationId);
  mode = 'invalid';
  assert.equal((await processWhatsAppOutbox(pool, options)).deadLetter, 1);
  const rejected = (await pool.query('SELECT * FROM whatsapp_outbox WHERE notification_id = $1', [second])).rows[0];
  assert.equal(rejected.status, 'dead_letter');
  assert.equal(rejected.attempts, 1);
  assert.equal(rejected.last_error_code, 'meta_131026');

  // Choice removed after queueing: suppressed at send time.
  await createNotification(pool, user.organizationId);
  assert.equal((await call(baseUrl, user, 'PUT', '/alerts', { event_types: [] })).status, 200);
  mode = 'ok';
  assert.equal((await processWhatsAppOutbox(pool, options)).suppressed, 1);

  // Provider disabled: rows wait as blocked_config and resume once configured.
  assert.equal((await call(baseUrl, user, 'PUT', '/alerts', { event_types: ['offer_submitted'] })).status, 200);
  const third = await createNotification(pool, user.organizationId);
  assert.equal((await processWhatsAppOutbox(pool, { now })).blockedConfig, 1);
  assert.equal((await processWhatsAppOutbox(pool, options)).sent, 1);
  assert.equal((await pool.query('SELECT status FROM whatsapp_outbox WHERE notification_id = $1', [third])).rows[0].status, 'sent');

  const logText = lines.join('\n');
  assert.ok(lines.some((line) => line.includes('whatsapp_delivery_failed')));
  assert.ok(logText.includes('+91******3210'));
  for (const secret of ['919876543210', '9876543210', META_TOKEN, APP_SECRET]) assert.ok(!logText.includes(secret), 'logs never contain full numbers or credentials');
});

test('send rate limiter keeps bursts small and honours provider pauses', () => {
  let current = 0;
  const limiter = createSendRateLimiter({ perMinute: 12, now: () => current });
  assert.equal(limiter.available(), 1);
  assert.equal(limiter.take(), true);
  assert.equal(limiter.take(), false);
  current += 5000;
  assert.equal(limiter.take(), true);
  limiter.pause(60000);
  current += 30000;
  assert.equal(limiter.available(), 0);
  current += 31000;
  assert.equal(limiter.take(), true);
  const meta = createSendRateLimiter({ perMinute: 600, now: () => current });
  assert.equal(meta.available(), 50);
});

test('with WHATSAPP_PROVIDER unset the app boots, settings say unavailable, opt-out still works and webhooks are not exposed', async (context) => {
  const { baseUrl, pool, client, settings } = await startApp(context, { env: { NODE_ENV: 'test' } });
  assert.equal(settings.provider, 'disabled');
  assert.equal(client, null);
  const user = await registerAgency(baseUrl, pool);
  const state = await (await call(baseUrl, user, 'GET', '')).json();
  assert.equal(state.available, false);
  assert.equal(state.provider, 'disabled');
  const start = await call(baseUrl, user, 'POST', '/contact', { phone: '9876543210', consent: true });
  assert.equal(start.status, 503);
  assert.equal((await start.json()).error.code, 'WHATSAPP_NOT_CONFIGURED');
  assert.equal((await call(baseUrl, user, 'POST', '/opt-out', {})).status, 200);
  assert.equal((await fetch(`${baseUrl}/v1/integrations/whatsapp/meta/webhook?hub.mode=subscribe&hub.verify_token=x&hub.challenge=1`)).status, 404);
  assert.equal((await fetch(`${baseUrl}/v1/integrations/whatsapp/meta/webhook`, { method: 'POST', body: '{}' })).status, 404);
  assert.equal((await fetch(`${baseUrl}/v1/integrations/whatsapp/wasender/webhook`, { method: 'POST', body: '{}' })).status, 404);
  const health = await whatsappHealth(pool, { env: {} });
  assert.equal(health.provider, 'disabled');
  assert.equal(health.enabled, false);
  assert.equal(health.configError, null);
});
