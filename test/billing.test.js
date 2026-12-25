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
import { loadBillingConfig, billingReadinessProblems } from '../src/services/billing/config.js';
import { changeCredits, creditBalance, withTransaction } from '../src/services/billing/credits.js';
import { applyOfferBillingRules, mapRazorpaySubscriptionStatus, mapStripeSubscriptionStatus } from '../src/services/billing/service.js';
import {
  razorpaySignature, stripeSignatureHeader, verifyRazorpayPaymentSignature, verifyRazorpaySubscriptionSignature, verifyRazorpayWebhook, verifyStripeWebhook,
} from '../src/services/billing/signatures.js';
import { financialYear, formatInvoiceNumber, gstBreakdown, priceWithTax, proportionalSplit, splitGross } from '../src/services/billing/tax.js';

const migrationDirectory = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const migrations = await Promise.all((await readdir(migrationDirectory)).filter((name) => name.endsWith('.sql')).sort()
  .map((name) => readFile(`${migrationDirectory}${name}`, 'utf8')));
const tokenKey = randomBytes(32);
const mfaKey = randomBytes(32);
const testPassword = randomUUID();
const RZP_SECRET = 'rzp_test_secret_value';
const RZP_WEBHOOK = 'rzp_webhook_secret_value';
const STRIPE_WEBHOOK = 'whsec_test_secret_value';
const pools = new Map();
const year = financialYear(new Date());

const billingEnv = (extra = {}) => ({
  RAZORPAY_KEY_ID: 'rzp_test_key', RAZORPAY_KEY_SECRET: RZP_SECRET, RAZORPAY_WEBHOOK_SECRET: RZP_WEBHOOK,
  STRIPE_SECRET_KEY: 'sk_test_value', STRIPE_WEBHOOK_SECRET: STRIPE_WEBHOOK,
  BILLING_SELLER_NAME: 'VoyageHub Test Private Limited', BILLING_SELLER_ADDRESS: 'Andheri East, Mumbai 400069',
  BILLING_SELLER_GSTIN: '27ABCDE1234F1Z5', BILLING_APP_URL: 'http://localhost:5173', ...extra,
});

async function startApp(context, { env = billingEnv(), providers = {} } = {}) {
  const database = new PGlite();
  await database.waitReady;
  const pool = new EmbeddedPostgresPool(database);
  for (const migration of migrations) await pool.exec(migration);
  const server = createApp({
    pool, secureCookies: false, tokenEncryptionKey: tokenKey, mfaEncryptionKey: mfaKey, emailDelivery: async () => {},
    billingConfig: loadBillingConfig(env), billingProviders: providers, logger: { info() {}, warn() {}, error() {}, debug() {} },
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  pools.set(baseUrl, pool);
  context.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    pools.delete(baseUrl);
    await pool.end();
  });
  return { pool, baseUrl };
}

let counter = 0;
async function register(baseUrl, { admin = false } = {}) {
  counter += 1;
  const email = `billing-${counter}@example.test`;
  const response = await fetch(`${baseUrl}/v1/auth/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ full_name: `Billing Person ${counter}`, organization_name: `Billing Org ${counter}`, email, country_code: 'IN', business_type: 'agency', password: testPassword }),
  });
  assert.equal(response.status, 201, await response.clone().text());
  const account = await response.json();
  const pool = pools.get(baseUrl);
  await pool.query('UPDATE users SET email_verified_at = NOW() WHERE id = $1', [account.user.id]);
  const login = await fetch(`${baseUrl}/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password: testPassword, business_type: 'agency' }) });
  assert.equal(login.status, 200);
  // Promoted after sign-in, as the other suites do, so the session exists without an MFA challenge.
  if (admin) {
    await pool.query('UPDATE users SET is_platform_admin = TRUE WHERE id = $1', [account.user.id]);
    await pool.query('INSERT INTO user_mfa (user_id, secret_ciphertext, enabled) VALUES ($1, $2, TRUE)', [account.user.id, createTotpEnrollment(email, mfaKey).secretCiphertext]);
  }
  return { session: await login.json(), cookie: login.headers.get('set-cookie').split(';')[0], organizationId: account.organization.id, userId: account.user.id };
}

async function api(baseUrl, path, account, { method = 'GET', body } = {}) {
  const headers = { cookie: account.cookie };
  if (method !== 'GET') {
    headers['content-type'] = 'application/json';
    headers['x-csrf-token'] = account.session.csrfToken;
  }
  const response = await fetch(`${baseUrl}${path}`, { method, headers, ...(method !== 'GET' ? { body: JSON.stringify(body ?? {}) } : {}) });
  const text = await response.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: response.status, body: parsed };
}

async function enable(baseUrl, admin, keys) {
  for (const key of keys) assert.equal((await api(baseUrl, `/v1/admin/settings/${key}`, admin, { method: 'PUT', body: { value: true } })).status, 200);
}

function razorpayWebhook(baseUrl, payload, { eventId = null, signature = null } = {}) {
  const body = JSON.stringify(payload);
  return fetch(`${baseUrl}/v1/billing/webhooks/razorpay`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-razorpay-signature': signature ?? razorpaySignature(RZP_WEBHOOK, body), ...(eventId ? { 'x-razorpay-event-id': eventId } : {}) },
    body,
  });
}

function stripeWebhook(baseUrl, event, { header = null } = {}) {
  const body = JSON.stringify(event);
  return fetch(`${baseUrl}/v1/billing/webhooks/stripe`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': header ?? stripeSignatureHeader({ rawBody: Buffer.from(body), secret: STRIPE_WEBHOOK }) }, body,
  });
}

function fakeRazorpay() {
  const state = { orders: new Map(), payments: new Map(), subscriptions: new Map(), plans: [], refunds: [], calls: [] };
  const adapter = {
    name: 'razorpay', keyId: 'rzp_test_key', keySecret: RZP_SECRET, webhookSecret: RZP_WEBHOOK,
    async createOrder(params) { const id = `order_${state.orders.size + 1}`; state.orders.set(id, { ...params, id }); return { id, amount: params.amount, currency: params.currency }; },
    async fetchPayment(id) { const payment = state.payments.get(id); if (!payment) throw Object.assign(new Error('BAD_REQUEST'), { statusCode: 400 }); return { ...payment }; },
    async capturePayment(id) { const payment = state.payments.get(id); payment.status = 'captured'; state.calls.push(['capture', id]); return { ...payment }; },
    async createPlan(params) { const id = `plan_${state.plans.length + 1}`; state.plans.push({ ...params, id }); return { id }; },
    async createSubscription(params) { const id = `sub_${state.subscriptions.size + 1}`; state.subscriptions.set(id, { id, plan_id: params.planId, status: 'created', notes: params.notes }); return { id, status: 'created' }; },
    async fetchSubscription(id) { return { ...state.subscriptions.get(id) }; },
    async cancelSubscription(id, atCycleEnd) { state.calls.push(['cancel', id, atCycleEnd]); const subscription = state.subscriptions.get(id); if (!atCycleEnd) { subscription.status = 'cancelled'; subscription.ended_at = Math.floor(Date.now() / 1000); } return { ...subscription }; },
    async changeSubscriptionPlan(id, planId) { state.calls.push(['change', id, planId]); return { ...state.subscriptions.get(id) }; },
    async resumeSubscription(id) { state.subscriptions.get(id).status = 'active'; return { ...state.subscriptions.get(id) }; },
    async refund(paymentId, params) { const id = `rfnd_${state.refunds.length + 1}`; state.refunds.push({ id, paymentId, ...params }); return { id, status: 'processed', amount: params.amount }; },
  };
  return { state, adapter };
}

function fakeStripe() {
  const state = { sessions: new Map(), subscriptions: new Map(), invoices: new Map(), prices: [], refunds: [], calls: [] };
  const adapter = {
    name: 'stripe', webhookSecret: STRIPE_WEBHOOK, toleranceSeconds: 300,
    async createCustomer(params, key) { state.calls.push(['customer', key]); return { id: 'cus_1' }; },
    async createPrice(params, key) { const id = `price_${state.prices.length + 1}`; state.prices.push({ ...params, id, key }); return { id }; },
    async createCheckoutSession(params, key) { const id = `cs_${state.sessions.size + 1}`; state.sessions.set(id, { ...params, id, key }); return { id, url: `https://checkout.stripe.test/${id}` }; },
    async retrieveCheckoutSession(id) { return { ...state.sessions.get(id).remote }; },
    async retrieveSubscription(id) { return structuredClone(state.subscriptions.get(id)); },
    async updateSubscription(id, params, key) { state.calls.push(['update', id, params, key]); const subscription = state.subscriptions.get(id); if ('cancel_at_period_end' in params) subscription.cancel_at_period_end = params.cancel_at_period_end; return structuredClone(subscription); },
    async cancelSubscription(id) { state.subscriptions.get(id).status = 'canceled'; return structuredClone(state.subscriptions.get(id)); },
    async retrieveInvoice(id) { return structuredClone(state.invoices.get(id)); },
    async createPortalSession(params) { return { url: `https://billing.stripe.test/${params.customer}` }; },
    async createRefund(params, key) { const id = `re_${state.refunds.length + 1}`; state.refunds.push({ ...params, id, key }); return { id, status: 'succeeded', amount: params.amount }; },
  };
  return { state, adapter };
}

test('signature checks follow the Razorpay and Stripe algorithms and reject tampering', () => {
  const signature = razorpaySignature(RZP_SECRET, 'order_A|pay_B');
  assert.equal(verifyRazorpayPaymentSignature({ orderId: 'order_A', paymentId: 'pay_B', signature, keySecret: RZP_SECRET }), true);
  assert.equal(verifyRazorpayPaymentSignature({ orderId: 'order_X', paymentId: 'pay_B', signature, keySecret: RZP_SECRET }), false);
  assert.equal(verifyRazorpayPaymentSignature({ orderId: 'order_A', paymentId: 'pay_B', signature: 'zz', keySecret: RZP_SECRET }), false);
  assert.equal(verifyRazorpayPaymentSignature({ orderId: 'order_A', paymentId: 'pay_B', signature, keySecret: 'other' }), false);
  const subscriptionSignature = razorpaySignature(RZP_SECRET, 'pay_B|sub_C');
  assert.equal(verifyRazorpaySubscriptionSignature({ subscriptionId: 'sub_C', paymentId: 'pay_B', signature: subscriptionSignature, keySecret: RZP_SECRET }), true);
  assert.equal(verifyRazorpaySubscriptionSignature({ subscriptionId: 'sub_D', paymentId: 'pay_B', signature: subscriptionSignature, keySecret: RZP_SECRET }), false);

  const body = Buffer.from('{"event":"payment.captured"}');
  assert.equal(verifyRazorpayWebhook({ rawBody: body, signature: razorpaySignature(RZP_WEBHOOK, body), secret: RZP_WEBHOOK }), true);
  assert.equal(verifyRazorpayWebhook({ rawBody: Buffer.from('{"event":"payment.captured" }'), signature: razorpaySignature(RZP_WEBHOOK, body), secret: RZP_WEBHOOK }), false);

  const now = Date.now();
  const header = stripeSignatureHeader({ rawBody: body, secret: STRIPE_WEBHOOK, timestamp: Math.floor(now / 1000) });
  assert.equal(verifyStripeWebhook({ rawBody: body, header, secret: STRIPE_WEBHOOK, now }), true);
  assert.equal(verifyStripeWebhook({ rawBody: body, header, secret: 'whsec_other', now }), false);
  assert.equal(verifyStripeWebhook({ rawBody: body, header, secret: STRIPE_WEBHOOK, now: now + 301000 }), false, 'outside the 5 minute tolerance');
  const signatureValue = header.split('v1=')[1];
  assert.equal(verifyStripeWebhook({ rawBody: body, header: `t=${Math.floor(now / 1000)},v0=${signatureValue}`, secret: STRIPE_WEBHOOK, now }), false, 'v0 is ignored');
  assert.equal(verifyStripeWebhook({ rawBody: body, header: `t=${Math.floor(now / 1000)},v1=${'0'.repeat(64)},v1=${signatureValue},payload=ab`, secret: STRIPE_WEBHOOK, now }), true, 'any matching v1 passes');
});

test('GST maths, financial years and invoice numbers follow Indian rules', () => {
  assert.equal(financialYear(new Date('2027-03-31T18:29:00Z')), '26-27');
  assert.equal(financialYear(new Date('2027-03-31T18:30:00Z')), '27-28', 'IST midnight starts the new year');
  assert.equal(formatInvoiceNumber({ prefix: 'VH', financialYear: '26-27', sequence: 7, documentType: 'invoice' }), 'VH/26-27/00007');
  assert.equal(formatInvoiceNumber({ prefix: 'VHX', financialYear: '26-27', sequence: 99999, documentType: 'credit_note' }).length, 16);
  assert.deepEqual(gstBreakdown({ taxMinor: 18001, sellerStateCode: '27', buyerStateCode: '27' }), { cgst: 9000, sgst: 9001, igst: 0, intraState: true });
  assert.deepEqual(gstBreakdown({ taxMinor: 18001, sellerStateCode: '27', buyerStateCode: '29' }), { cgst: 0, sgst: 0, igst: 18001, intraState: false });
  const config = loadBillingConfig(billingEnv());
  assert.deepEqual(priceWithTax(config, 'INR', 100000), { subtotal: 100000, tax: 18000, total: 118000, rateBps: 1800 });
  assert.deepEqual(priceWithTax(config, 'USD', 1000), { subtotal: 1000, tax: 0, total: 1000, rateBps: 0 }, 'exports carry no GST');
  assert.equal(priceWithTax(loadBillingConfig(billingEnv({ BILLING_SELLER_GSTIN: undefined })), 'INR', 1000).tax, 0, 'unregistered seller charges no GST');
  assert.deepEqual(splitGross(118000, 1800), { subtotal: 100000, tax: 18000 });
  const odd = splitGross(99999, 1800);
  assert.equal(odd.subtotal + odd.tax, 99999);
  assert.deepEqual(proportionalSplit(59000, 118000, 100000), { subtotal: 50000, tax: 9000 });
  assert.equal(mapRazorpaySubscriptionStatus('halted'), 'past_due');
  assert.equal(mapRazorpaySubscriptionStatus('completed'), 'expired');
  assert.equal(mapStripeSubscriptionStatus('incomplete_expired'), 'expired');
  assert.equal(mapStripeSubscriptionStatus('unpaid'), 'past_due');
  assert.ok(billingReadinessProblems(loadBillingConfig({ NODE_ENV: 'production' })).length >= 3);
  assert.deepEqual(billingReadinessProblems(loadBillingConfig({ ...billingEnv(), BILLING_APP_URL: 'https://app.example.test', NODE_ENV: 'production' })), []);
});

test('billing stays hidden while the switches are off and production refuses to switch on without keys', async (context) => {
  const { baseUrl, pool } = await startApp(context, { env: { NODE_ENV: 'production' } });
  const admin = await register(baseUrl, { admin: true });
  const member = await register(baseUrl);
  for (const path of ['/v1/billing/status', '/v1/billing/overview', '/v1/billing/invoices']) {
    assert.equal((await api(baseUrl, path, member)).status, 404, path);
  }
  assert.equal((await api(baseUrl, '/v1/billing/checkout', member, { method: 'POST', body: { kind: 'credit_pack', code: 'pack' } })).status, 404);
  assert.equal((await razorpayWebhook(baseUrl, { event: 'payment.captured' })).status, 404, 'webhooks are off without a secret');
  assert.equal((await stripeWebhook(baseUrl, { id: 'evt_1', type: 'invoice.paid' })).status, 404);
  const refused = await api(baseUrl, '/v1/admin/settings/monetization_credits_enabled', admin, { method: 'PUT', body: { value: true } });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error.code, 'BILLING_NOT_READY');
  assert.doesNotMatch(JSON.stringify(refused.body), /secret_value/);
  assert.equal((await api(baseUrl, '/v1/admin/settings/monetization_credits_enabled', admin, { method: 'PUT', body: { value: false } })).status, 200, 'turning off is always allowed');
  assert.equal((await api(baseUrl, '/v1/admin/settings/monetization_commission_enabled', admin, { method: 'PUT', body: { value: true } })).status, 200, 'other switches are unaffected');

  // Admins prepare plans before launch; every change is audited.
  const plan = await api(baseUrl, '/v1/admin/billing/plans', admin, { method: 'POST', body: { code: 'starter', name: 'Starter', interval: 'month', audience: 'seller', features: { monthlyCredits: 10, maxOffersPerMonth: 30 }, prices: [{ currency: 'INR', amountMinor: 99900 }] } });
  assert.equal(plan.status, 200, JSON.stringify(plan.body));
  assert.equal((await api(baseUrl, '/v1/admin/billing/plans', admin, { method: 'POST', body: { code: 'starter', name: 'Again', interval: 'month', prices: [{ currency: 'INR', amountMinor: 99900 }] } })).status, 409);
  assert.equal((await api(baseUrl, '/v1/admin/billing/plans', admin, { method: 'POST', body: { code: 'cheap', name: 'Cheap', interval: 'month', prices: [{ currency: 'INR', amountMinor: 50.5 }] } })).status, 400, 'integer minor units only');
  const updated = await api(baseUrl, `/v1/admin/billing/plans/${plan.body.plan.id}`, admin, { method: 'PATCH', body: { name: 'Starter plus', prices: [{ currency: 'INR', amountMinor: 129900 }] } });
  assert.equal(updated.body.plan.prices[0].amountMinor, 129900);
  assert.equal((await api(baseUrl, '/v1/admin/billing/plans', member)).status, 403);
  const audit = await api(baseUrl, '/v1/admin/audit-events?source=billing', admin);
  assert.deepEqual(audit.body.events.map((event) => event.action).sort(), ['billing.plan_created', 'billing.plan_updated']);
  const readiness = await api(baseUrl, '/v1/admin/billing/readiness', admin);
  assert.equal(readiness.body.ready, false);
  assert.equal((await pool.query('SELECT COUNT(*)::int AS count FROM billing_payments')).rows[0].count, 0);
});

test('credit ledger never goes negative and rejects edits', async (context) => {
  const { baseUrl, pool } = await startApp(context);
  const admin = await register(baseUrl, { admin: true });
  const seller = await register(baseUrl);
  await enable(baseUrl, admin, ['monetization_credits_enabled']);
  assert.equal((await api(baseUrl, `/v1/admin/billing/organizations/${seller.organizationId}/credits`, admin, { method: 'POST', body: { amount: 3, note: 'Pilot welcome credits' } })).status, 200);
  assert.equal((await api(baseUrl, `/v1/admin/billing/organizations/${seller.organizationId}/credits`, admin, { method: 'POST', body: { amount: -10, reason: 'admin_adjustment', note: 'Too much taken' } })).body.error.code, 'INSUFFICIENT_CREDITS');

  // Five offers race for three credits: exactly three are charged.
  const results = await Promise.all(Array.from({ length: 5 }, () => withTransaction(pool, (client) => applyOfferBillingRules(client, { organizationId: seller.organizationId, offerId: randomUUID(), actorUserId: seller.userId }))));
  assert.equal(results.filter((result) => result.ok).length, 3);
  assert.equal(results.filter((result) => result.code === 'INSUFFICIENT_CREDITS').length, 2);
  assert.equal(await creditBalance(pool, seller.organizationId), 0);
  const sum = await pool.query('SELECT COALESCE(SUM(amount), 0)::int AS total FROM billing_credit_ledger WHERE organization_id = $1', [seller.organizationId]);
  assert.equal(sum.rows[0].total, 0, 'balance equals the ledger sum');

  // The same offer is never charged twice.
  await withTransaction(pool, (client) => changeCredits(client, { organizationId: seller.organizationId, amount: 2, reason: 'admin_grant' }));
  const offerId = randomUUID();
  await withTransaction(pool, (client) => applyOfferBillingRules(client, { organizationId: seller.organizationId, offerId, actorUserId: seller.userId }));
  await withTransaction(pool, (client) => applyOfferBillingRules(client, { organizationId: seller.organizationId, offerId, actorUserId: seller.userId }));
  assert.equal(await creditBalance(pool, seller.organizationId), 1);

  await assert.rejects(pool.query('UPDATE billing_credit_accounts SET balance = -1 WHERE organization_id = $1', [seller.organizationId]));
  await assert.rejects(pool.query('UPDATE billing_credit_ledger SET amount = 100 WHERE organization_id = $1', [seller.organizationId]), /append-only/);
  await assert.rejects(pool.query('DELETE FROM billing_credit_ledger WHERE organization_id = $1', [seller.organizationId]), /append-only/);

  // Switch off: offers are free again.
  assert.equal((await api(baseUrl, '/v1/admin/settings/monetization_credits_enabled', admin, { method: 'PUT', body: { value: false } })).status, 200);
  assert.deepEqual(await withTransaction(pool, (client) => applyOfferBillingRules(client, { organizationId: seller.organizationId, offerId: randomUUID(), actorUserId: seller.userId })), { ok: true });
  assert.equal(await creditBalance(pool, seller.organizationId), 1);
});

test('Razorpay: server-side pricing, signature checks, idempotent webhooks, GST invoices, refunds and subscriptions', async (context) => {
  const razorpay = fakeRazorpay();
  const { baseUrl, pool } = await startApp(context, { providers: { razorpay: razorpay.adapter } });
  const admin = await register(baseUrl, { admin: true });
  const org = await register(baseUrl);
  await enable(baseUrl, admin, ['monetization_credits_enabled', 'monetization_subscriptions_enabled', 'monetization_featured_listings_enabled']);
  assert.equal((await api(baseUrl, '/v1/admin/billing/catalog', admin, { method: 'POST', body: { kind: 'credit_pack', code: 'pack-10', name: '10 credits', credits: 10, prices: { INR: 100000 } } })).status, 200);
  const status = await api(baseUrl, '/v1/billing/status', org);
  assert.equal(status.body.provider, 'razorpay');
  assert.equal(status.body.checkoutAvailable, true);
  assert.equal((await api(baseUrl, '/v1/billing/profile', org, { method: 'PUT', body: { legalName: 'Billing Org Pvt Ltd', stateCode: '27', address: 'Pune' } })).status, 200);

  // The browser cannot set the amount.
  assert.equal((await api(baseUrl, '/v1/billing/checkout', org, { method: 'POST', body: { kind: 'credit_pack', code: 'pack-10', amountMinor: 1 } })).status, 400);
  const checkout = await api(baseUrl, '/v1/billing/checkout', org, { method: 'POST', body: { kind: 'credit_pack', code: 'pack-10' } });
  assert.equal(checkout.status, 200, JSON.stringify(checkout.body));
  assert.equal(checkout.body.amountMinor, 118000, '₹1,000 + 18% GST');
  assert.equal(razorpay.state.orders.get(checkout.body.orderId).amount, 118000);
  assert.equal(razorpay.state.orders.get(checkout.body.orderId).receipt, checkout.body.paymentId);
  razorpay.state.payments.set('pay_1', { id: 'pay_1', order_id: checkout.body.orderId, amount: 118000, currency: 'INR', status: 'authorized' });

  const bad = await api(baseUrl, '/v1/billing/razorpay/verify', org, { method: 'POST', body: { razorpay_order_id: checkout.body.orderId, razorpay_payment_id: 'pay_1', razorpay_signature: razorpaySignature('wrong', `${checkout.body.orderId}|pay_1`) } });
  assert.equal(bad.body.error.code, 'INVALID_SIGNATURE');
  const verified = await api(baseUrl, '/v1/billing/razorpay/verify', org, { method: 'POST', body: { razorpay_order_id: checkout.body.orderId, razorpay_payment_id: 'pay_1', razorpay_signature: razorpaySignature(RZP_SECRET, `${checkout.body.orderId}|pay_1`) } });
  assert.equal(verified.body.status, 'paid', JSON.stringify(verified.body));
  assert.deepEqual(razorpay.state.calls[0], ['capture', 'pay_1'], 'authorized payments are captured');
  assert.equal(await creditBalance(pool, org.organizationId), 10);

  // The same capture arriving by webhook (twice) changes nothing.
  const capturedEvent = { event: 'payment.captured', payload: { payment: { entity: { id: 'pay_1', order_id: checkout.body.orderId, amount: 118000, currency: 'INR', status: 'captured' } } } };
  assert.equal((await razorpayWebhook(baseUrl, capturedEvent, { eventId: 'evt_rzp_1', signature: 'deadbeef' })).status, 400);
  const first = await razorpayWebhook(baseUrl, capturedEvent, { eventId: 'evt_rzp_1' });
  assert.equal(first.status, 200);
  assert.equal((await first.json()).duplicate, false);
  assert.equal((await (await razorpayWebhook(baseUrl, capturedEvent, { eventId: 'evt_rzp_1' })).json()).duplicate, true);
  assert.equal(await creditBalance(pool, org.organizationId), 10);
  const invoices = await api(baseUrl, '/v1/billing/invoices', org);
  assert.equal(invoices.body.invoices.length, 1);
  assert.equal(invoices.body.invoices[0].invoiceNumber, `VH/${year}/00001`);
  assert.deepEqual([invoices.body.invoices[0].cgstMinor, invoices.body.invoices[0].sgstMinor, invoices.body.invoices[0].igstMinor], [9000, 9000, 0], 'Maharashtra buyer: CGST + SGST');
  const documentResponse = await fetch(`${baseUrl}/v1/billing/invoices/${invoices.body.invoices[0].id}/document`, { headers: { cookie: org.cookie } });
  const html = await documentResponse.text();
  assert.match(documentResponse.headers.get('content-type'), /text\/html/);
  assert.match(html, /Tax Invoice/);
  assert.match(html, /GSTIN 27ABCDE1234F1Z5/);
  assert.match(html, /CGST @ 9%/);

  // A payment that does not match the order is never fulfilled.
  const second = await api(baseUrl, '/v1/billing/checkout', org, { method: 'POST', body: { kind: 'credit_pack', code: 'pack-10' } });
  razorpay.state.payments.set('pay_2', { id: 'pay_2', order_id: second.body.orderId, amount: 100, currency: 'INR', status: 'captured' });
  const mismatch = await api(baseUrl, '/v1/billing/razorpay/verify', org, { method: 'POST', body: { razorpay_order_id: second.body.orderId, razorpay_payment_id: 'pay_2', razorpay_signature: razorpaySignature(RZP_SECRET, `${second.body.orderId}|pay_2`) } });
  assert.equal(mismatch.body.error.code, 'PAYMENT_MISMATCH');
  assert.equal(await creditBalance(pool, org.organizationId), 10);

  // Webhook-only fulfilment for an inter-state buyer (Karnataka GSTIN): IGST, next invoice number.
  await api(baseUrl, '/v1/billing/profile', org, { method: 'PUT', body: { gstin: '29ABCDE1234F1Z5' } });
  const third = await api(baseUrl, '/v1/billing/checkout', org, { method: 'POST', body: { kind: 'credit_pack', code: 'pack-10' } });
  razorpay.state.payments.set('pay_3', { id: 'pay_3', order_id: third.body.orderId, amount: 118000, currency: 'INR', status: 'captured' });
  assert.equal((await razorpayWebhook(baseUrl, { event: 'order.paid', payload: { payment: { entity: { id: 'pay_3', order_id: third.body.orderId } } } }, { eventId: 'evt_rzp_3' })).status, 200);
  assert.equal(await creditBalance(pool, org.organizationId), 20);
  const igst = (await api(baseUrl, '/v1/billing/invoices', org)).body.invoices[0];
  assert.equal(igst.invoiceNumber, `VH/${year}/00002`);
  assert.deepEqual([igst.cgstMinor, igst.sgstMinor, igst.igstMinor], [0, 0, 18000]);

  // Partial refund: credits reversed pro rata, credit note with proportional tax, no over-refund.
  const refund = await api(baseUrl, `/v1/admin/billing/payments/${checkout.body.paymentId}/refund`, admin, { method: 'POST', body: { amountMinor: 59000, reason: 'Customer asked for half back' } });
  assert.equal(refund.status, 200, JSON.stringify(refund.body));
  assert.equal(refund.body.refund.status, 'processed');
  assert.equal(refund.body.refund.creditsReversed, 5);
  assert.equal(razorpay.state.refunds[0].paymentId, 'pay_1');
  assert.equal(await creditBalance(pool, org.organizationId), 15);
  assert.equal((await api(baseUrl, `/v1/admin/billing/payments/${checkout.body.paymentId}/refund`, admin, { method: 'POST', body: { amountMinor: 60000, reason: 'Too much money' } })).status, 400);
  const creditNote = (await pool.query("SELECT * FROM billing_invoices WHERE document_type = 'credit_note'")).rows[0];
  assert.equal(creditNote.invoice_number, `VHC/${year}/00001`);
  assert.deepEqual([Number(creditNote.subtotal_minor), Number(creditNote.cgst_minor), Number(creditNote.sgst_minor)], [50000, 4500, 4500], 'credit note follows the original intra-state split');
  // The provider later confirms the same refund: still one refund, one credit note.
  assert.equal((await razorpayWebhook(baseUrl, { event: 'refund.processed', payload: { refund: { entity: { id: 'rfnd_1', payment_id: 'pay_1', amount: 59000, status: 'processed' } } } }, { eventId: 'evt_rzp_rf' })).status, 200);
  assert.equal((await pool.query('SELECT COUNT(*)::int AS count FROM billing_invoices WHERE refund_id IS NOT NULL')).rows[0].count, 1);
  assert.equal((await pool.query("SELECT status FROM billing_payments WHERE id = $1", [checkout.body.paymentId])).rows[0].status, 'partially_refunded');

  // Featured listing purchase for a seller.
  await pool.query("UPDATE organizations SET business_type = 'dmc' WHERE id = $1", [org.organizationId]);
  assert.equal((await api(baseUrl, '/v1/admin/billing/catalog', admin, { method: 'POST', body: { kind: 'featured_listing', code: 'featured-30', name: 'Featured 30 days', durationDays: 30, prices: { INR: 200000 } } })).status, 200);
  const featured = await api(baseUrl, '/v1/billing/checkout', org, { method: 'POST', body: { kind: 'featured_listing', code: 'featured-30' } });
  razorpay.state.payments.set('pay_4', { id: 'pay_4', order_id: featured.body.orderId, amount: 236000, currency: 'INR', status: 'captured' });
  await razorpayWebhook(baseUrl, { event: 'payment.captured', payload: { payment: { entity: { id: 'pay_4', order_id: featured.body.orderId } } } }, { eventId: 'evt_rzp_4' });
  const overview = await api(baseUrl, '/v1/billing/overview', org);
  assert.equal(overview.body.featuredListings.periods.length, 1);

  // Subscription: checkout, signature check, renewal charge with plan credits.
  const plan = await api(baseUrl, '/v1/admin/billing/plans', admin, { method: 'POST', body: { code: 'pro', name: 'Pro', interval: 'month', audience: 'all', features: { monthlyCredits: 20, maxOffersPerMonth: null }, prices: [{ currency: 'INR', amountMinor: 200000 }] } });
  assert.equal(plan.status, 200);
  const started = await api(baseUrl, '/v1/billing/subscription', org, { method: 'POST', body: { planCode: 'pro' } });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  assert.equal(razorpay.state.plans[0].amount, 236000, 'provider plan carries the GST-inclusive price');
  assert.equal(razorpay.state.plans[0].period, 'monthly');
  const remoteId = started.body.razorpaySubscriptionId;
  const now = Math.floor(Date.now() / 1000);
  Object.assign(razorpay.state.subscriptions.get(remoteId), { status: 'active', current_start: now, current_end: now + 30 * 86400 });
  assert.equal((await api(baseUrl, '/v1/billing/subscription/razorpay/verify', org, { method: 'POST', body: { razorpay_subscription_id: remoteId, razorpay_payment_id: 'pay_s1', razorpay_signature: razorpaySignature(RZP_SECRET, `pay_s1|sub_other`) } })).body.error.code, 'INVALID_SIGNATURE');
  const activated = await api(baseUrl, '/v1/billing/subscription/razorpay/verify', org, { method: 'POST', body: { razorpay_subscription_id: remoteId, razorpay_payment_id: 'pay_s1', razorpay_signature: razorpaySignature(RZP_SECRET, `pay_s1|${remoteId}`) } });
  assert.equal(activated.body.subscription.status, 'active');
  assert.equal((await api(baseUrl, '/v1/billing/subscription', org, { method: 'POST', body: { planCode: 'pro' } })).body.error.code, 'SUBSCRIPTION_EXISTS');
  razorpay.state.payments.set('pay_s1', { id: 'pay_s1', amount: 236000, currency: 'INR', status: 'captured' });
  const charged = { event: 'subscription.charged', payload: { subscription: { entity: { id: remoteId, status: 'active' } }, payment: { entity: { id: 'pay_s1', amount: 236000, currency: 'INR' } } } };
  assert.equal((await razorpayWebhook(baseUrl, charged, { eventId: 'evt_rzp_s1' })).status, 200);
  const renewal = (await pool.query("SELECT * FROM billing_payments WHERE provider_payment_id = 'pay_s1'")).rows[0];
  assert.deepEqual([Number(renewal.subtotal_minor), Number(renewal.tax_minor)], [200000, 36000]);
  assert.equal(await creditBalance(pool, org.organizationId), 35, 'plan allowance of 20 credits');

  // Out-of-order: a stale "activated" event after the subscription was cancelled keeps the cancelled state.
  assert.equal((await api(baseUrl, '/v1/billing/subscription/cancel', org, { method: 'POST', body: { atPeriodEnd: false } })).body.subscription.status, 'canceled');
  const stale = await razorpayWebhook(baseUrl, { event: 'subscription.activated', payload: { subscription: { entity: { id: remoteId, status: 'active' } } } }, { eventId: 'evt_rzp_stale' });
  assert.equal(stale.status, 200);
  assert.equal((await pool.query('SELECT status FROM billing_subscriptions WHERE provider_subscription_id = $1', [remoteId])).rows[0].status, 'canceled');

  // Admin webhook log and replay.
  const events = await api(baseUrl, '/v1/admin/billing/webhook-events', admin);
  assert.ok(events.body.events.length >= 5);
  const replay = await api(baseUrl, `/v1/admin/billing/webhook-events/${events.body.events.find((event) => event.eventId === 'evt_rzp_s1').id}/replay`, admin, { method: 'POST' });
  assert.equal(replay.status, 200);
  assert.equal(await creditBalance(pool, org.organizationId), 35, 'replay is idempotent');
  assert.equal((await pool.query("SELECT COUNT(*)::int AS count FROM billing_invoices WHERE document_type = 'invoice'")).rows[0].count, 4);
  const sequence = (await pool.query("SELECT invoice_number FROM billing_invoices WHERE document_type = 'invoice' ORDER BY sequence_number")).rows.map((row) => row.invoice_number);
  assert.deepEqual(sequence, [1, 2, 3, 4].map((number) => `VH/${year}/0000${number}`), 'gapless sequence');
});

test('Stripe: checkout sessions, out-of-order subscription events, invoices, refunds and cancel/resume', async (context) => {
  const stripe = fakeStripe();
  const { baseUrl, pool } = await startApp(context, { providers: { stripe: stripe.adapter } });
  const admin = await register(baseUrl, { admin: true });
  const org = await register(baseUrl);
  await enable(baseUrl, admin, ['monetization_credits_enabled', 'monetization_subscriptions_enabled']);
  assert.equal((await api(baseUrl, `/v1/admin/billing/organizations/${org.organizationId}/provider`, admin, { method: 'PUT', body: { provider: null, currency: 'USD' } })).status, 200);
  await api(baseUrl, '/v1/admin/billing/catalog', admin, { method: 'POST', body: { kind: 'credit_pack', code: 'pack-usd', name: '5 credits', credits: 5, prices: { USD: 1000 } } });
  assert.equal((await api(baseUrl, '/v1/billing/status', org)).body.provider, 'stripe');

  const checkout = await api(baseUrl, '/v1/billing/checkout', org, { method: 'POST', body: { kind: 'credit_pack', code: 'pack-usd' } });
  assert.equal(checkout.status, 200, JSON.stringify(checkout.body));
  assert.match(checkout.body.url, /^https:\/\/checkout\.stripe\.test\//);
  const session = stripe.state.sessions.get('cs_1');
  assert.equal(session.key, `checkout:${checkout.body.paymentId}`, 'Idempotency-Key per payment');
  assert.equal(session.line_items[0].price_data.unit_amount, 1000);
  assert.equal(session.line_items[0].price_data.currency, 'usd');
  session.remote = { id: 'cs_1', mode: 'payment', payment_status: 'paid', status: 'complete', amount_total: 1000, currency: 'usd', payment_intent: 'pi_1' };

  const event = { id: 'evt_st_1', type: 'checkout.session.completed', data: { object: { id: 'cs_1' } } };
  const old = Math.floor(Date.now() / 1000) - 600;
  assert.equal((await stripeWebhook(baseUrl, event, { header: stripeSignatureHeader({ rawBody: Buffer.from(JSON.stringify(event)), secret: STRIPE_WEBHOOK, timestamp: old }) })).status, 400, 'replayed old delivery rejected');
  assert.equal((await stripeWebhook(baseUrl, event, { header: stripeSignatureHeader({ rawBody: Buffer.from(JSON.stringify(event)), secret: 'whsec_wrong' }) })).status, 400);
  assert.equal((await stripeWebhook(baseUrl, event)).status, 200);
  assert.equal((await (await stripeWebhook(baseUrl, event)).json()).duplicate, true);
  assert.equal(await creditBalance(pool, org.organizationId), 5);
  const confirm = await api(baseUrl, '/v1/billing/stripe/confirm', org, { method: 'POST', body: { reference: checkout.body.paymentId } });
  assert.equal(confirm.body.payment.status, 'paid');
  assert.equal(await creditBalance(pool, org.organizationId), 5);
  const exportInvoice = (await api(baseUrl, '/v1/billing/invoices', org)).body.invoices[0];
  assert.deepEqual([exportInvoice.currency, exportInvoice.totalMinor, exportInvoice.igstMinor], ['USD', 1000, 0]);

  // Subscription events arrive before checkout.session.completed links the ids.
  await api(baseUrl, '/v1/admin/billing/plans', admin, { method: 'POST', body: { code: 'growth', name: 'Growth', interval: 'year', audience: 'all', features: { monthlyCredits: 0 }, prices: [{ currency: 'USD', amountMinor: 2000 }] } });
  const started = await api(baseUrl, '/v1/billing/subscription', org, { method: 'POST', body: { planCode: 'growth' } });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  assert.deepEqual(stripe.state.prices[0].recurring, { interval: 'year', interval_count: 1 });
  const subscriptionSession = stripe.state.sessions.get('cs_2');
  assert.equal(subscriptionSession.mode, 'subscription');
  assert.equal(subscriptionSession.subscription_data.metadata.subscriptionId, started.body.subscriptionId);
  const now = Math.floor(Date.now() / 1000);
  stripe.state.subscriptions.set('sub_s1', { id: 'sub_s1', status: 'active', cancel_at_period_end: false, cancel_at: null, canceled_at: null, ended_at: null, metadata: { subscriptionId: started.body.subscriptionId }, items: { data: [{ id: 'si_1', price: { id: 'price_1' }, current_period_start: now, current_period_end: now + 365 * 86400 }] } });
  assert.equal((await stripeWebhook(baseUrl, { id: 'evt_st_2', type: 'customer.subscription.updated', data: { object: { id: 'sub_s1', status: 'incomplete' } } })).status, 200);
  const linked = (await pool.query('SELECT * FROM billing_subscriptions WHERE id = $1', [started.body.subscriptionId])).rows[0];
  assert.equal(linked.provider_subscription_id, 'sub_s1');
  assert.equal(linked.status, 'active', 'retrieved object state wins over the event payload');
  subscriptionSession.remote = { id: 'cs_2', mode: 'subscription', subscription: 'sub_s1', metadata: { subscriptionId: started.body.subscriptionId } };
  assert.equal((await stripeWebhook(baseUrl, { id: 'evt_st_3', type: 'checkout.session.completed', data: { object: { id: 'cs_2' } } })).status, 200);

  stripe.state.invoices.set('in_1', { id: 'in_1', status: 'paid', amount_paid: 2000, currency: 'usd', parent: { subscription_details: { subscription: 'sub_s1' } }, payments: { data: [{ payment: { payment_intent: 'pi_s1' } }] } });
  assert.equal((await stripeWebhook(baseUrl, { id: 'evt_st_4', type: 'invoice.paid', data: { object: { id: 'in_1' } } })).status, 200);
  const renewal = (await pool.query("SELECT * FROM billing_payments WHERE provider_payment_id = 'in_1'")).rows[0];
  assert.equal(Number(renewal.amount_minor), 2000);
  const refund = await api(baseUrl, `/v1/admin/billing/payments/${renewal.id}/refund`, admin, { method: 'POST', body: { reason: 'Goodwill refund for the year' } });
  assert.equal(refund.body.refund.status, 'processed');
  assert.equal(stripe.state.refunds[0].payment_intent, 'pi_s1');
  assert.equal(stripe.state.refunds[0].key, `refund:${refund.body.refund.id}`);
  assert.equal((await pool.query('SELECT status FROM billing_payments WHERE id = $1', [renewal.id])).rows[0].status, 'refunded');

  const canceling = await api(baseUrl, '/v1/billing/subscription/cancel', org, { method: 'POST', body: { atPeriodEnd: true } });
  assert.equal(canceling.body.subscription.cancelAtPeriodEnd, true);
  assert.equal(canceling.body.subscription.status, 'active');
  const resumed = await api(baseUrl, '/v1/billing/subscription/resume', org, { method: 'POST' });
  assert.equal(resumed.body.subscription.cancelAtPeriodEnd, false);
  assert.equal((await api(baseUrl, '/v1/billing/portal', org, { method: 'POST' })).body.url, 'https://billing.stripe.test/cus_1');
  const payments = await api(baseUrl, '/v1/admin/billing/payments?provider=stripe', admin);
  assert.equal(payments.body.total, 2);
});
