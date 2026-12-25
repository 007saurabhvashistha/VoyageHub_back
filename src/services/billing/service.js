import { randomUUID } from 'node:crypto';
import { config } from '../../config/index.js';
import { recordOrganizationEvent } from '../organizationAudit.js';
import { getSetting } from '../platformSettings.js';
import { billingReadinessProblems, chooseProvider, providerReady } from './config.js';
import { billingSwitches, currentEntitlement, getCatalogItem, getPlan, planMatchesOrganization, quote } from './catalog.js';
import { BillingError, changeCredits, withTransaction } from './credits.js';
import { issueCreditNote, issueInvoice } from './invoices.js';
import { bodyDigest, verifyRazorpayPaymentSignature, verifyRazorpaySubscriptionSignature, verifyRazorpayWebhook, verifyStripeWebhook } from './signatures.js';
import { splitGross, taxApplies } from './tax.js';

// ctx = { pool, providers, config: billingConfig, logger }

const toDate = (unixSeconds) => (Number.isFinite(Number(unixSeconds)) && Number(unixSeconds) > 0 ? new Date(Number(unixSeconds) * 1000) : null);
const idOf = (value) => (typeof value === 'string' ? value : value?.id ?? null);

// Provider states mapped onto our state machine: incomplete, trialing, active, past_due, canceled, expired.
export function mapRazorpaySubscriptionStatus(status) {
  return {
    created: 'incomplete', authenticated: 'trialing', active: 'active', pending: 'past_due', halted: 'past_due',
    paused: 'past_due', cancelled: 'canceled', completed: 'expired', expired: 'expired',
  }[status] ?? 'incomplete';
}

export function mapStripeSubscriptionStatus(status) {
  return {
    incomplete: 'incomplete', incomplete_expired: 'expired', trialing: 'trialing', active: 'active',
    past_due: 'past_due', unpaid: 'past_due', paused: 'past_due', canceled: 'canceled',
  }[status] ?? 'incomplete';
}

async function adapterFor(ctx, provider) {
  if (!providerReady(ctx.config, provider)) throw new BillingError(503, 'BILLING_NOT_CONFIGURED', 'Online payment is not available yet. Contact platform support.');
  const adapter = await ctx.providers.get(provider);
  if (!adapter) throw new BillingError(503, 'BILLING_NOT_CONFIGURED', 'Online payment is not available yet. Contact platform support.');
  return adapter;
}

function providerFailure(ctx, provider, operation, error) {
  ctx.logger?.error?.('billing_provider_error', { provider, operation, status: error?.statusCode ?? error?.status ?? null, code: error?.error?.code ?? error?.code ?? null });
  return new BillingError(502, 'PAYMENT_PROVIDER_ERROR', 'The payment provider could not complete this step. Try again in a moment.');
}

export async function getBillingProfile(db, organizationId) {
  const result = await db.query('SELECT * FROM billing_profiles WHERE organization_id = $1', [organizationId]);
  return result.rows[0] ?? null;
}

export async function billingContextFor(ctx, organizationId) {
  const profile = await getBillingProfile(ctx.pool, organizationId);
  const currency = profile?.currency?.trim() || config.defaultCurrency;
  const provider = chooseProvider(ctx.config, currency, profile?.preferred_provider ?? null);
  return { profile, currency, provider, checkoutAvailable: providerReady(ctx.config, provider) };
}

async function ensureStripeCustomer(ctx, adapter, auth, profile) {
  if (profile?.stripe_customer_id) return profile.stripe_customer_id;
  let customer;
  try {
    customer = await adapter.createCustomer({
      name: profile?.legal_name || auth.organization_name,
      email: profile?.billing_email || auth.email,
      metadata: { organizationId: auth.organization_id },
    }, `customer:${auth.organization_id}`);
  } catch (error) {
    throw providerFailure(ctx, 'stripe', 'customer.create', error);
  }
  await ctx.pool.query(
    `INSERT INTO billing_profiles (organization_id, stripe_customer_id) VALUES ($1, $2)
     ON CONFLICT (organization_id) DO UPDATE SET stripe_customer_id = COALESCE(billing_profiles.stripe_customer_id, EXCLUDED.stripe_customer_id), updated_at = NOW()`,
    [auth.organization_id, customer.id],
  );
  return (await getBillingProfile(ctx.pool, auth.organization_id)).stripe_customer_id;
}

const returnUrls = (ctx, reference) => ({
  success_url: `${ctx.config.appUrl}/workspace?billing=success&reference=${encodeURIComponent(reference)}`,
  cancel_url: `${ctx.config.appUrl}/workspace?billing=canceled`,
});

// ---------------------------------------------------------------- one-time purchases

export async function startCheckout(ctx, auth, { kind, code }) {
  const switches = await billingSwitches(ctx.pool);
  if (kind === 'credit_pack' && !switches.credits) throw new BillingError(404, 'NOT_FOUND', 'The requested resource was not found.');
  if (kind === 'featured_listing') {
    if (!switches.featuredListings) throw new BillingError(404, 'NOT_FOUND', 'The requested resource was not found.');
    if (!['dmc', 'hotelier'].includes(auth.business_type)) throw new BillingError(403, 'ROLE_FORBIDDEN', 'Featured listings are for seller organizations.');
  }
  const item = await getCatalogItem(ctx.pool, { code });
  if (!item || !item.active || item.kind !== kind) throw new BillingError(404, 'CATALOG_ITEM_NOT_FOUND', 'This item is not available.');
  const { profile, currency, provider } = await billingContextFor(ctx, auth.organization_id);
  const net = item.prices[currency];
  if (!net) throw new BillingError(409, 'PRICE_UNAVAILABLE', `This item has no ${currency} price yet.`);
  const adapter = await adapterFor(ctx, provider);
  const price = quote(ctx.config, net, currency);
  const paymentId = randomUUID();
  const description = kind === 'credit_pack' ? `${item.name} (${item.credits} credits)` : `${item.name} (${item.durationDays} days featured listing)`;
  await ctx.pool.query(
    `INSERT INTO billing_payments (id, organization_id, provider, purpose, currency, subtotal_minor, tax_minor, amount_minor, catalog_item_id, credits, duration_days, description, created_by_user_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
    [paymentId, auth.organization_id, provider, kind, currency, price.subtotal, price.tax, price.total, item.id, item.credits, item.durationDays, description, auth.user_id],
  );
  const notes = { paymentId, organizationId: auth.organization_id, purpose: kind };
  try {
    if (provider === 'razorpay') {
      const order = await adapter.createOrder({ amount: price.total, currency, receipt: paymentId, notes });
      if (Number(order.amount) !== price.total || order.currency !== currency) throw new Error('Order amount mismatch');
      await ctx.pool.query('UPDATE billing_payments SET provider_order_id = $2, updated_at = NOW() WHERE id = $1', [paymentId, order.id]);
      return { provider, paymentId, keyId: adapter.keyId, orderId: order.id, amountMinor: price.total, currency, name: ctx.config.seller.name ?? 'VoyageHub', description, prefill: { email: profile?.billing_email || auth.email } };
    }
    const customer = await ensureStripeCustomer(ctx, adapter, auth, profile);
    const session = await adapter.createCheckoutSession({
      mode: 'payment',
      customer,
      client_reference_id: paymentId,
      line_items: [{ quantity: 1, price_data: { currency: currency.toLowerCase(), unit_amount: price.total, product_data: { name: description } } }],
      metadata: notes,
      payment_intent_data: { metadata: notes },
      ...returnUrls(ctx, paymentId),
    }, `checkout:${paymentId}`);
    await ctx.pool.query('UPDATE billing_payments SET provider_order_id = $2, updated_at = NOW() WHERE id = $1', [paymentId, session.id]);
    return { provider, paymentId, url: session.url, amountMinor: price.total, currency };
  } catch (error) {
    await ctx.pool.query("UPDATE billing_payments SET status = 'failed', updated_at = NOW() WHERE id = $1 AND status = 'created'", [paymentId]);
    if (error instanceof BillingError) throw error;
    throw providerFailure(ctx, provider, 'checkout.create', error);
  }
}

// Marks a payment paid and delivers what was bought, exactly once (row lock + fulfilled_at), then issues the
// tax invoice. Safe to call from the browser confirmation, a webhook, a replay and a retry at the same time.
async function fulfillPayment(ctx, paymentId, { providerPaymentId = null, providerRefundRef = null, eventId = null }) {
  return withTransaction(ctx.pool, async (client) => {
    const locked = await client.query('SELECT * FROM billing_payments WHERE id = $1 FOR UPDATE', [paymentId]);
    const payment = locked.rows[0];
    if (!payment) throw new BillingError(404, 'PAYMENT_NOT_FOUND', 'This payment does not exist.');
    if (payment.fulfilled_at) return { payment, duplicate: true };
    const updated = (await client.query(
      `UPDATE billing_payments SET status = CASE WHEN status IN ('created', 'failed', 'expired') THEN 'paid' ELSE status END,
         provider_payment_id = COALESCE(provider_payment_id, $2), provider_refund_ref = COALESCE(provider_refund_ref, $3),
         raw_event_id = COALESCE(raw_event_id, $4), paid_at = COALESCE(paid_at, NOW()), fulfilled_at = NOW(), updated_at = NOW()
       WHERE id = $1 RETURNING *`,
      [paymentId, providerPaymentId, providerRefundRef, eventId],
    )).rows[0];
    if (updated.purpose === 'credit_pack' && updated.credits) {
      await changeCredits(client, { organizationId: updated.organization_id, amount: updated.credits, reason: 'purchase', paymentId: updated.id, referenceType: 'payment', referenceId: updated.id, idempotencyKey: `payment:${updated.id}` });
    }
    if (updated.purpose === 'featured_listing' && updated.duration_days) {
      // A new period starts when the current one ends, so buying twice extends the listing.
      const latest = await client.query('SELECT MAX(ends_at) AS ends_at FROM billing_featured_listings WHERE organization_id = $1 AND canceled_at IS NULL AND ends_at > NOW()', [updated.organization_id]);
      const startsAt = latest.rows[0]?.ends_at ? new Date(latest.rows[0].ends_at) : new Date();
      await client.query(
        `INSERT INTO billing_featured_listings (id, organization_id, payment_id, starts_at, ends_at) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (payment_id) DO NOTHING`,
        [randomUUID(), updated.organization_id, updated.id, startsAt, new Date(startsAt.getTime() + updated.duration_days * 86400000)],
      );
    }
    if (updated.purpose === 'subscription' && updated.plan_id && await getSetting(client, 'monetization_credits_enabled')) {
      const plan = await client.query('SELECT features FROM billing_plans WHERE id = $1', [updated.plan_id]);
      const allowance = Number(plan.rows[0]?.features?.monthlyCredits ?? 0);
      if (allowance > 0) {
        await changeCredits(client, { organizationId: updated.organization_id, amount: allowance, reason: 'plan_allowance', paymentId: updated.id, referenceType: 'payment', referenceId: updated.id, idempotencyKey: `payment:${updated.id}` });
      }
    }
    await issueInvoice(client, ctx.config, updated);
    await recordOrganizationEvent(client, {
      organizationId: updated.organization_id, actorUserId: updated.created_by_user_id, action: 'billing.payment_received',
      details: { paymentId: updated.id, purpose: updated.purpose, amountMinor: Number(updated.amount_minor), currency: updated.currency, provider: updated.provider },
    });
    return { payment: updated, duplicate: false };
  });
}

async function markPaymentStatus(db, paymentId, status) {
  await db.query("UPDATE billing_payments SET status = $2, updated_at = NOW() WHERE id = $1 AND status = 'created'", [paymentId, status]);
}

// Razorpay one-time payment: trust the payment object fetched from Razorpay, not the browser or event order.
async function settleRazorpayOrderPayment(ctx, payment, providerPaymentId, eventId = null) {
  const adapter = await adapterFor(ctx, 'razorpay');
  let remote;
  try {
    remote = await adapter.fetchPayment(providerPaymentId);
  } catch (error) {
    throw providerFailure(ctx, 'razorpay', 'payment.fetch', error);
  }
  if (remote.order_id !== payment.provider_order_id || Number(remote.amount) !== Number(payment.amount_minor) || remote.currency !== payment.currency.trim()) {
    ctx.logger?.error?.('billing_amount_mismatch', { provider: 'razorpay', paymentId: payment.id });
    throw new BillingError(409, 'PAYMENT_MISMATCH', 'The payment does not match this order. Contact platform support.');
  }
  if (remote.status === 'authorized') {
    try {
      remote = await adapter.capturePayment(providerPaymentId, Number(payment.amount_minor), payment.currency.trim());
    } catch (error) {
      throw providerFailure(ctx, 'razorpay', 'payment.capture', error);
    }
  }
  if (remote.status === 'failed') {
    await markPaymentStatus(ctx.pool, payment.id, 'failed');
    return { status: 'failed' };
  }
  if (remote.status !== 'captured') return { status: 'pending' };
  const result = await fulfillPayment(ctx, payment.id, { providerPaymentId, eventId });
  return { status: 'paid', duplicate: result.duplicate };
}

export async function confirmRazorpayCheckout(ctx, auth, { orderId, paymentId: providerPaymentId, signature }) {
  const payment = (await ctx.pool.query(
    "SELECT * FROM billing_payments WHERE provider = 'razorpay' AND provider_order_id = $1 AND organization_id = $2",
    [orderId, auth.organization_id],
  )).rows[0];
  if (!payment) throw new BillingError(404, 'PAYMENT_NOT_FOUND', 'This payment does not exist.');
  const adapter = await adapterFor(ctx, 'razorpay');
  if (!verifyRazorpayPaymentSignature({ orderId: payment.provider_order_id, paymentId: providerPaymentId, signature, keySecret: adapter.keySecret })) {
    throw new BillingError(400, 'INVALID_SIGNATURE', 'The payment confirmation could not be verified.');
  }
  return { paymentId: payment.id, ...(await settleRazorpayOrderPayment(ctx, payment, providerPaymentId)) };
}

// Stripe Checkout (both modes): the retrieved Session is the source of truth.
async function settleStripeCheckoutSession(ctx, sessionId, eventId = null) {
  const adapter = await adapterFor(ctx, 'stripe');
  let session;
  try {
    session = await adapter.retrieveCheckoutSession(sessionId);
  } catch (error) {
    throw providerFailure(ctx, 'stripe', 'checkout.retrieve', error);
  }
  if (session.mode === 'subscription') {
    const local = (await ctx.pool.query(
      "SELECT id FROM billing_subscriptions WHERE provider = 'stripe' AND (provider_checkout_id = $1 OR id::text = $2)",
      [session.id, session.metadata?.subscriptionId ?? session.client_reference_id ?? ''],
    )).rows[0];
    const remoteId = idOf(session.subscription);
    if (!local || !remoteId) return 'ignored';
    await ctx.pool.query(
      "UPDATE billing_subscriptions SET provider_subscription_id = COALESCE(provider_subscription_id, $2), updated_at = NOW() WHERE id = $1",
      [local.id, remoteId],
    );
    await syncStripeSubscription(ctx, remoteId);
    return 'processed';
  }
  const payment = (await ctx.pool.query("SELECT * FROM billing_payments WHERE provider = 'stripe' AND provider_order_id = $1", [session.id])).rows[0];
  if (!payment) return 'ignored';
  if (session.payment_status === 'paid' || session.payment_status === 'no_payment_required') {
    if (Number(session.amount_total) !== Number(payment.amount_minor) || String(session.currency).toUpperCase() !== payment.currency.trim()) {
      ctx.logger?.error?.('billing_amount_mismatch', { provider: 'stripe', paymentId: payment.id });
      throw new BillingError(409, 'PAYMENT_MISMATCH', 'The payment does not match this order. Contact platform support.');
    }
    const intentId = idOf(session.payment_intent);
    await fulfillPayment(ctx, payment.id, { providerPaymentId: intentId, providerRefundRef: intentId, eventId });
    return 'processed';
  }
  if (session.status === 'expired') await markPaymentStatus(ctx.pool, payment.id, 'expired');
  return 'processed';
}

export async function confirmStripeCheckout(ctx, auth, { reference }) {
  const payment = (await ctx.pool.query("SELECT * FROM billing_payments WHERE id = $1 AND organization_id = $2 AND provider = 'stripe'", [reference, auth.organization_id])).rows[0];
  if (payment?.provider_order_id) {
    await settleStripeCheckoutSession(ctx, payment.provider_order_id);
    return paymentStatus(ctx.pool, auth.organization_id, payment.id);
  }
  const subscription = (await ctx.pool.query("SELECT provider_checkout_id FROM billing_subscriptions WHERE id = $1 AND organization_id = $2 AND provider = 'stripe'", [reference, auth.organization_id])).rows[0];
  if (!subscription?.provider_checkout_id) throw new BillingError(404, 'PAYMENT_NOT_FOUND', 'This payment does not exist.');
  await settleStripeCheckoutSession(ctx, subscription.provider_checkout_id);
  return { subscription: await currentSubscription(ctx.pool, auth.organization_id) };
}

export async function paymentStatus(db, organizationId, paymentId) {
  const row = (await db.query('SELECT id, status, purpose, amount_minor, currency, fulfilled_at FROM billing_payments WHERE id = $1 AND organization_id = $2', [paymentId, organizationId])).rows[0];
  if (!row) throw new BillingError(404, 'PAYMENT_NOT_FOUND', 'This payment does not exist.');
  return { payment: { id: row.id, status: row.status, purpose: row.purpose, amountMinor: Number(row.amount_minor), currency: row.currency.trim(), fulfilled: Boolean(row.fulfilled_at) } };
}

// ---------------------------------------------------------------- subscriptions

export async function currentSubscription(db, organizationId) {
  const row = (await db.query(
    `SELECT subscription.*, plan.code AS plan_code, plan.name AS plan_name, plan.billing_interval, plan.features
     FROM billing_subscriptions subscription JOIN billing_plans plan ON plan.id = subscription.plan_id
     WHERE subscription.organization_id = $1 AND subscription.status <> 'incomplete'
     ORDER BY (subscription.status IN ('trialing', 'active', 'past_due')) DESC, subscription.created_at DESC LIMIT 1`,
    [organizationId],
  )).rows[0];
  if (!row) return null;
  return {
    id: row.id, provider: row.provider, status: row.status, planCode: row.plan_code, planName: row.plan_name, interval: row.billing_interval,
    features: row.features, amountMinor: Number(row.amount_minor), currency: row.currency.trim(),
    currentPeriodStart: row.current_period_start, currentPeriodEnd: row.current_period_end, cancelAtPeriodEnd: row.cancel_at_period_end,
    canceledAt: row.canceled_at, endedAt: row.ended_at,
  };
}

async function ensureRazorpayPlan(ctx, adapter, plan, currency, gross) {
  const row = (await ctx.pool.query('SELECT * FROM billing_plan_prices WHERE plan_id = $1 AND currency = $2', [plan.id, currency])).rows[0];
  if (row?.razorpay_plan_id && Number(row.provider_amount_minor) === gross) return row.razorpay_plan_id;
  let created;
  try {
    created = await adapter.createPlan({ period: plan.interval === 'year' ? 'yearly' : 'monthly', interval: 1, name: plan.name, amount: gross, currency, notes: { planCode: plan.code } });
  } catch (error) {
    throw providerFailure(ctx, 'razorpay', 'plan.create', error);
  }
  await ctx.pool.query('UPDATE billing_plan_prices SET razorpay_plan_id = $3, provider_amount_minor = $4 WHERE plan_id = $1 AND currency = $2', [plan.id, currency, created.id, gross]);
  return created.id;
}

async function ensureStripePrice(ctx, adapter, plan, currency, gross) {
  const row = (await ctx.pool.query('SELECT * FROM billing_plan_prices WHERE plan_id = $1 AND currency = $2', [plan.id, currency])).rows[0];
  if (row?.stripe_price_id && Number(row.provider_amount_minor) === gross) return row.stripe_price_id;
  let created;
  try {
    created = await adapter.createPrice({
      currency: currency.toLowerCase(), unit_amount: gross, recurring: { interval: plan.interval, interval_count: 1 },
      product_data: { name: plan.name, metadata: { planCode: plan.code } }, metadata: { planCode: plan.code },
    }, `price:${plan.id}:${currency}:${gross}:${plan.interval}`);
  } catch (error) {
    throw providerFailure(ctx, 'stripe', 'price.create', error);
  }
  await ctx.pool.query('UPDATE billing_plan_prices SET stripe_price_id = $3, provider_amount_minor = $4 WHERE plan_id = $1 AND currency = $2', [plan.id, currency, created.id, gross]);
  return created.id;
}

// Creates provider plans/prices for every active plan price (used by `npm run billing:sync-plans`).
export async function syncProviderPlans(ctx) {
  const results = [];
  const plans = await ctx.pool.query('SELECT id FROM billing_plans WHERE active');
  for (const { id } of plans.rows) {
    const plan = await getPlan(ctx.pool, { id });
    for (const price of plan.prices) {
      const provider = chooseProvider(ctx.config, price.currency);
      const adapter = await adapterFor(ctx, provider);
      const gross = quote(ctx.config, price.amountMinor, price.currency).total;
      const providerId = provider === 'razorpay'
        ? await ensureRazorpayPlan(ctx, adapter, plan, price.currency, gross)
        : await ensureStripePrice(ctx, adapter, plan, price.currency, gross);
      results.push({ plan: plan.code, currency: price.currency, provider, providerId, amountMinor: gross });
    }
  }
  return results;
}

async function planAndPriceFor(ctx, auth, planCode, currency) {
  const plan = await getPlan(ctx.pool, { code: planCode });
  if (!plan || !plan.active || !planMatchesOrganization(plan, auth.business_type)) throw new BillingError(404, 'PLAN_NOT_FOUND', 'This plan is not available for your organization.');
  const price = plan.prices.find((item) => item.currency === currency);
  if (!price) throw new BillingError(409, 'PRICE_UNAVAILABLE', `This plan has no ${currency} price yet.`);
  return { plan, gross: quote(ctx.config, price.amountMinor, currency).total };
}

export async function startSubscription(ctx, auth, { planCode }) {
  const { profile, currency, provider } = await billingContextFor(ctx, auth.organization_id);
  const { plan, gross } = await planAndPriceFor(ctx, auth, planCode, currency);
  const live = await ctx.pool.query("SELECT 1 FROM billing_subscriptions WHERE organization_id = $1 AND status IN ('trialing', 'active', 'past_due')", [auth.organization_id]);
  if (live.rowCount) throw new BillingError(409, 'SUBSCRIPTION_EXISTS', 'Your organization already has a plan. Change or cancel it instead.');
  const adapter = await adapterFor(ctx, provider);
  // Earlier unfinished checkouts are abandoned so only the newest can activate.
  await ctx.pool.query("UPDATE billing_subscriptions SET status = 'expired', ended_at = NOW(), updated_at = NOW() WHERE organization_id = $1 AND status = 'incomplete'", [auth.organization_id]);
  const id = randomUUID();
  await ctx.pool.query(
    `INSERT INTO billing_subscriptions (id, organization_id, plan_id, provider, currency, amount_minor, created_by_user_id) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [id, auth.organization_id, plan.id, provider, currency, gross, auth.user_id],
  );
  const notes = { subscriptionId: id, organizationId: auth.organization_id, planCode: plan.code };
  try {
    if (provider === 'razorpay') {
      const providerPlanId = await ensureRazorpayPlan(ctx, adapter, plan, currency, gross);
      // Razorpay requires a fixed number of cycles: ten years either way.
      const remote = await adapter.createSubscription({ planId: providerPlanId, totalCount: plan.interval === 'year' ? 10 : 120, notes });
      await ctx.pool.query('UPDATE billing_subscriptions SET provider_subscription_id = $2, provider_status = $3, updated_at = NOW() WHERE id = $1', [id, remote.id, remote.status ?? null]);
      return { provider, subscriptionId: id, keyId: adapter.keyId, razorpaySubscriptionId: remote.id, name: ctx.config.seller.name ?? 'VoyageHub', description: `${plan.name} plan`, prefill: { email: profile?.billing_email || auth.email } };
    }
    const priceId = await ensureStripePrice(ctx, adapter, plan, currency, gross);
    const customer = await ensureStripeCustomer(ctx, adapter, auth, profile);
    const session = await adapter.createCheckoutSession({
      mode: 'subscription', customer, client_reference_id: id,
      line_items: [{ price: priceId, quantity: 1 }],
      metadata: notes, subscription_data: { metadata: notes },
      ...returnUrls(ctx, id),
    }, `subscription-checkout:${id}`);
    await ctx.pool.query('UPDATE billing_subscriptions SET provider_checkout_id = $2, updated_at = NOW() WHERE id = $1', [id, session.id]);
    return { provider, subscriptionId: id, url: session.url };
  } catch (error) {
    await ctx.pool.query("UPDATE billing_subscriptions SET status = 'expired', ended_at = NOW(), updated_at = NOW() WHERE id = $1 AND status = 'incomplete'", [id]);
    if (error instanceof BillingError) throw error;
    throw providerFailure(ctx, provider, 'subscription.create', error);
  }
}

async function applySubscriptionState(client, localId, state) {
  try {
    await client.query(
      `UPDATE billing_subscriptions SET status = $2, provider_status = $3, current_period_start = COALESCE($4, current_period_start),
         current_period_end = COALESCE($5, current_period_end), cancel_at_period_end = $6, canceled_at = COALESCE($7, canceled_at),
         ended_at = COALESCE($8, ended_at), plan_id = COALESCE($9, plan_id), last_synced_at = NOW(), updated_at = NOW()
       WHERE id = $1`,
      [localId, state.status, state.providerStatus, state.periodStart, state.periodEnd, state.cancelAtPeriodEnd, state.canceledAt, state.endedAt, state.planId],
    );
  } catch (error) {
    if (error.code === '23505') throw new BillingError(409, 'SUBSCRIPTION_CONFLICT', 'Another plan is already live for this organization.');
    throw error;
  }
}

// Out-of-order safe: every subscription event re-reads the subscription from Razorpay under a row lock and stores
// that state, whatever the event said.
export async function syncRazorpaySubscription(ctx, providerSubscriptionId) {
  const adapter = await adapterFor(ctx, 'razorpay');
  return withTransaction(ctx.pool, async (client) => {
    const local = (await client.query("SELECT * FROM billing_subscriptions WHERE provider = 'razorpay' AND provider_subscription_id = $1 FOR UPDATE", [providerSubscriptionId])).rows[0];
    if (!local) return null;
    let remote;
    try {
      remote = await adapter.fetchSubscription(providerSubscriptionId);
    } catch (error) {
      throw providerFailure(ctx, 'razorpay', 'subscription.fetch', error);
    }
    const status = mapRazorpaySubscriptionStatus(remote.status);
    const mappedPlan = remote.plan_id ? (await client.query('SELECT plan_id FROM billing_plan_prices WHERE razorpay_plan_id = $1', [remote.plan_id])).rows[0]?.plan_id : null;
    const terminal = status === 'canceled' || status === 'expired';
    await applySubscriptionState(client, local.id, {
      status, providerStatus: remote.status, periodStart: toDate(remote.current_start), periodEnd: toDate(remote.current_end),
      cancelAtPeriodEnd: terminal ? false : local.cancel_at_period_end, canceledAt: status === 'canceled' ? (toDate(remote.ended_at) ?? new Date()) : null,
      endedAt: terminal ? (toDate(remote.ended_at) ?? new Date()) : null, planId: mappedPlan ?? null,
    });
    return local.id;
  });
}

export async function syncStripeSubscription(ctx, providerSubscriptionId) {
  const adapter = await adapterFor(ctx, 'stripe');
  return withTransaction(ctx.pool, async (client) => {
    let local = (await client.query("SELECT * FROM billing_subscriptions WHERE provider = 'stripe' AND provider_subscription_id = $1 FOR UPDATE", [providerSubscriptionId])).rows[0];
    let remote;
    try {
      remote = await adapter.retrieveSubscription(providerSubscriptionId);
    } catch (error) {
      throw providerFailure(ctx, 'stripe', 'subscription.retrieve', error);
    }
    if (!local && remote.metadata?.subscriptionId) {
      // customer.subscription.* can arrive before checkout.session.completed links the ids.
      local = (await client.query(
        "UPDATE billing_subscriptions SET provider_subscription_id = $2 WHERE id = $1 AND provider = 'stripe' AND provider_subscription_id IS NULL RETURNING *",
        [remote.metadata.subscriptionId, providerSubscriptionId],
      )).rows[0];
      if (local) local = (await client.query('SELECT * FROM billing_subscriptions WHERE id = $1 FOR UPDATE', [local.id])).rows[0];
    }
    if (!local) return null;
    const item = remote.items?.data?.[0];
    const status = mapStripeSubscriptionStatus(remote.status);
    const mappedPlan = item?.price?.id ? (await client.query('SELECT plan_id FROM billing_plan_prices WHERE stripe_price_id = $1', [item.price.id])).rows[0]?.plan_id : null;
    await applySubscriptionState(client, local.id, {
      status, providerStatus: remote.status,
      // Since API version 2025-03-31 the period lives on subscription items; older shapes kept it on the subscription.
      periodStart: toDate(item?.current_period_start ?? remote.current_period_start), periodEnd: toDate(item?.current_period_end ?? remote.current_period_end),
      cancelAtPeriodEnd: Boolean(remote.cancel_at_period_end || (remote.cancel_at && status !== 'canceled')), canceledAt: toDate(remote.canceled_at),
      endedAt: toDate(remote.ended_at), planId: mappedPlan ?? null,
    });
    return local.id;
  });
}

async function liveSubscriptionRow(db, organizationId) {
  const row = (await db.query("SELECT * FROM billing_subscriptions WHERE organization_id = $1 AND status IN ('trialing', 'active', 'past_due')", [organizationId])).rows[0];
  if (!row) throw new BillingError(404, 'SUBSCRIPTION_NOT_FOUND', 'Your organization has no live plan.');
  return row;
}

export async function confirmRazorpaySubscription(ctx, auth, { subscriptionId: providerSubscriptionId, paymentId: providerPaymentId, signature }) {
  const local = (await ctx.pool.query("SELECT * FROM billing_subscriptions WHERE provider = 'razorpay' AND provider_subscription_id = $1 AND organization_id = $2", [providerSubscriptionId, auth.organization_id])).rows[0];
  if (!local) throw new BillingError(404, 'SUBSCRIPTION_NOT_FOUND', 'This subscription does not exist.');
  const adapter = await adapterFor(ctx, 'razorpay');
  if (!verifyRazorpaySubscriptionSignature({ subscriptionId: local.provider_subscription_id, paymentId: providerPaymentId, signature, keySecret: adapter.keySecret })) {
    throw new BillingError(400, 'INVALID_SIGNATURE', 'The payment confirmation could not be verified.');
  }
  await syncRazorpaySubscription(ctx, local.provider_subscription_id);
  return { subscription: await currentSubscription(ctx.pool, auth.organization_id) };
}

async function auditSubscription(ctx, auth, action, details) {
  await recordOrganizationEvent(ctx.pool, { organizationId: auth.organization_id, actorUserId: auth.user_id, action, details });
}

export async function cancelSubscription(ctx, auth, { atPeriodEnd = true }) {
  const local = await liveSubscriptionRow(ctx.pool, auth.organization_id);
  const adapter = await adapterFor(ctx, local.provider);
  try {
    if (local.provider === 'razorpay') {
      await adapter.cancelSubscription(local.provider_subscription_id, atPeriodEnd);
      if (atPeriodEnd) await ctx.pool.query('UPDATE billing_subscriptions SET cancel_at_period_end = TRUE, updated_at = NOW() WHERE id = $1', [local.id]);
    } else if (atPeriodEnd) {
      await adapter.updateSubscription(local.provider_subscription_id, { cancel_at_period_end: true }, `cancel:${local.id}:${randomUUID()}`);
    } else {
      await adapter.cancelSubscription(local.provider_subscription_id);
    }
  } catch (error) {
    throw providerFailure(ctx, local.provider, 'subscription.cancel', error);
  }
  await (local.provider === 'razorpay' ? syncRazorpaySubscription : syncStripeSubscription)(ctx, local.provider_subscription_id);
  await auditSubscription(ctx, auth, 'billing.subscription_canceled', { subscriptionId: local.id, atPeriodEnd });
  return { subscription: await currentSubscription(ctx.pool, auth.organization_id) };
}

export async function resumeSubscription(ctx, auth) {
  const local = await liveSubscriptionRow(ctx.pool, auth.organization_id);
  const adapter = await adapterFor(ctx, local.provider);
  if (local.provider === 'razorpay') {
    // Razorpay documents no way to undo a scheduled cancellation; only a paused subscription can resume.
    if (local.provider_status !== 'paused') throw new BillingError(409, 'RESUME_UNSUPPORTED', 'This plan cannot be resumed. Subscribe again after the current period ends.');
    try {
      await adapter.resumeSubscription(local.provider_subscription_id);
    } catch (error) {
      throw providerFailure(ctx, 'razorpay', 'subscription.resume', error);
    }
    await syncRazorpaySubscription(ctx, local.provider_subscription_id);
  } else {
    if (!local.cancel_at_period_end) throw new BillingError(409, 'NOT_CANCELING', 'This plan is not scheduled to cancel.');
    try {
      await adapter.updateSubscription(local.provider_subscription_id, { cancel_at_period_end: false }, `resume:${local.id}:${randomUUID()}`);
    } catch (error) {
      throw providerFailure(ctx, 'stripe', 'subscription.resume', error);
    }
    await syncStripeSubscription(ctx, local.provider_subscription_id);
  }
  await auditSubscription(ctx, auth, 'billing.subscription_resumed', { subscriptionId: local.id });
  return { subscription: await currentSubscription(ctx.pool, auth.organization_id) };
}

// Stripe switches immediately with proration; Razorpay switches at the end of the current cycle.
export async function changeSubscriptionPlan(ctx, auth, { planCode }) {
  const local = await liveSubscriptionRow(ctx.pool, auth.organization_id);
  const currency = local.currency.trim();
  const { plan, gross } = await planAndPriceFor(ctx, auth, planCode, currency);
  if (plan.id === local.plan_id) throw new BillingError(409, 'SAME_PLAN', 'Your organization is already on this plan.');
  const adapter = await adapterFor(ctx, local.provider);
  try {
    if (local.provider === 'razorpay') {
      const providerPlanId = await ensureRazorpayPlan(ctx, adapter, plan, currency, gross);
      await adapter.changeSubscriptionPlan(local.provider_subscription_id, providerPlanId);
      await syncRazorpaySubscription(ctx, local.provider_subscription_id);
    } else {
      const priceId = await ensureStripePrice(ctx, adapter, plan, currency, gross);
      const remote = await adapter.retrieveSubscription(local.provider_subscription_id);
      const itemId = remote.items?.data?.[0]?.id;
      await adapter.updateSubscription(local.provider_subscription_id, {
        items: [{ id: itemId, price: priceId }], proration_behavior: 'create_prorations', cancel_at_period_end: false,
        metadata: { subscriptionId: local.id, organizationId: auth.organization_id, planCode: plan.code },
      }, `change:${local.id}:${plan.id}:${randomUUID()}`);
      await ctx.pool.query('UPDATE billing_subscriptions SET amount_minor = $2, updated_at = NOW() WHERE id = $1', [local.id, gross]);
      await syncStripeSubscription(ctx, local.provider_subscription_id);
    }
  } catch (error) {
    if (error instanceof BillingError) throw error;
    throw providerFailure(ctx, local.provider, 'subscription.change', error);
  }
  await auditSubscription(ctx, auth, 'billing.subscription_plan_changed', { subscriptionId: local.id, planCode: plan.code, effective: local.provider === 'razorpay' ? 'cycle_end' : 'now' });
  return { subscription: await currentSubscription(ctx.pool, auth.organization_id), effective: local.provider === 'razorpay' ? 'cycle_end' : 'now' };
}

export async function createPortalSession(ctx, auth) {
  const profile = await getBillingProfile(ctx.pool, auth.organization_id);
  if (!profile?.stripe_customer_id) throw new BillingError(409, 'PORTAL_UNAVAILABLE', 'The billing portal is available after your first card payment.');
  const adapter = await adapterFor(ctx, 'stripe');
  try {
    const session = await adapter.createPortalSession({ customer: profile.stripe_customer_id, return_url: `${ctx.config.appUrl}/workspace?billing=portal` });
    return { url: session.url };
  } catch (error) {
    throw providerFailure(ctx, 'stripe', 'portal.create', error);
  }
}

// Renewal (and first) subscription charges become payments with a GST invoice. Gross amounts are split back into
// taxable value and GST because the provider charged the tax-inclusive plan price.
async function recordSubscriptionCharge(ctx, { provider, localSubscriptionId, providerPaymentId, providerRefundRef = null, grossMinor, currency, eventId }) {
  const local = (await ctx.pool.query('SELECT s.*, p.name AS plan_name, p.billing_interval FROM billing_subscriptions s JOIN billing_plans p ON p.id = s.plan_id WHERE s.id = $1', [localSubscriptionId])).rows[0];
  if (!local || !(grossMinor > 0)) return 'ignored';
  const split = taxApplies(ctx.config, currency) ? splitGross(grossMinor, ctx.config.gstRateBps) : { subtotal: grossMinor, tax: 0 };
  const inserted = await ctx.pool.query(
    `INSERT INTO billing_payments (id, organization_id, provider, purpose, currency, subtotal_minor, tax_minor, amount_minor, provider_payment_id, provider_refund_ref, subscription_id, plan_id, description, created_by_user_id)
     VALUES ($1, $2, $3, 'subscription', $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
     ON CONFLICT (provider, provider_payment_id) DO NOTHING RETURNING id`,
    [randomUUID(), local.organization_id, provider, currency, split.subtotal, split.tax, grossMinor, providerPaymentId, providerRefundRef, local.id, local.plan_id, `${local.plan_name} plan (${local.billing_interval === 'year' ? 'yearly' : 'monthly'})`, local.created_by_user_id],
  );
  const paymentId = inserted.rows[0]?.id ?? (await ctx.pool.query('SELECT id FROM billing_payments WHERE provider = $1 AND provider_payment_id = $2', [provider, providerPaymentId])).rows[0].id;
  await fulfillPayment(ctx, paymentId, { providerPaymentId, providerRefundRef, eventId });
  return 'processed';
}

async function recordRazorpaySubscriptionPayment(ctx, localSubscriptionId, paymentEntity, eventId) {
  const adapter = await adapterFor(ctx, 'razorpay');
  let remote;
  try {
    remote = await adapter.fetchPayment(paymentEntity.id);
  } catch (error) {
    throw providerFailure(ctx, 'razorpay', 'payment.fetch', error);
  }
  if (remote.status !== 'captured') return 'ignored';
  return recordSubscriptionCharge(ctx, { provider: 'razorpay', localSubscriptionId, providerPaymentId: remote.id, grossMinor: Number(remote.amount), currency: remote.currency, eventId });
}

async function recordStripeInvoice(ctx, invoiceId, eventId) {
  const adapter = await adapterFor(ctx, 'stripe');
  let invoice;
  try {
    invoice = await adapter.retrieveInvoice(invoiceId);
  } catch (error) {
    throw providerFailure(ctx, 'stripe', 'invoice.retrieve', error);
  }
  const remoteSubscriptionId = idOf(invoice.parent?.subscription_details?.subscription ?? invoice.subscription);
  if (invoice.status !== 'paid' || !remoteSubscriptionId) return 'ignored';
  let local = (await ctx.pool.query("SELECT id FROM billing_subscriptions WHERE provider = 'stripe' AND provider_subscription_id = $1", [remoteSubscriptionId])).rows[0];
  if (!local) {
    await syncStripeSubscription(ctx, remoteSubscriptionId);
    local = (await ctx.pool.query("SELECT id FROM billing_subscriptions WHERE provider = 'stripe' AND provider_subscription_id = $1", [remoteSubscriptionId])).rows[0];
    if (!local) return 'ignored';
  }
  const intent = idOf(invoice.payments?.data?.find((entry) => entry.payment?.payment_intent)?.payment?.payment_intent ?? invoice.payment_intent);
  await syncStripeSubscription(ctx, remoteSubscriptionId);
  return recordSubscriptionCharge(ctx, { provider: 'stripe', localSubscriptionId: local.id, providerPaymentId: invoice.id, providerRefundRef: intent, grossMinor: Number(invoice.amount_paid), currency: String(invoice.currency).toUpperCase(), eventId });
}

// ---------------------------------------------------------------- refunds

const refundStatusFromProvider = (status) => ({ processed: 'processed', succeeded: 'processed', pending: 'pending', requires_action: 'pending', failed: 'failed', canceled: 'failed' }[status] ?? 'pending');

async function finalizeRefund(client, ctx, refundId) {
  const refund = (await client.query('SELECT * FROM billing_refunds WHERE id = $1 FOR UPDATE', [refundId])).rows[0];
  const payment = (await client.query('SELECT * FROM billing_payments WHERE id = $1 FOR UPDATE', [refund.payment_id])).rows[0];
  if (refund.status === 'processed') {
    await issueCreditNote(client, ctx.config, payment, refund);
    if (payment.purpose === 'featured_listing' && Number(payment.refunded_minor) >= Number(payment.amount_minor)) {
      await client.query('UPDATE billing_featured_listings SET canceled_at = NOW() WHERE payment_id = $1 AND canceled_at IS NULL', [payment.id]);
    }
  }
  return { refund, payment };
}

async function applyRefundOutcome(ctx, refundId, providerRefund) {
  return withTransaction(ctx.pool, async (client) => {
    const current = (await client.query('SELECT * FROM billing_refunds WHERE id = $1 FOR UPDATE', [refundId])).rows[0];
    const status = refundStatusFromProvider(providerRefund.status);
    if (current.status !== 'failed' && status === 'failed') {
      // Release the reserved amount so the payment can be refunded again.
      await client.query(
        `UPDATE billing_payments SET refunded_minor = refunded_minor - $2,
           status = CASE WHEN refunded_minor - $2 = 0 THEN 'paid' ELSE 'partially_refunded' END, updated_at = NOW() WHERE id = $1`,
        [current.payment_id, current.amount_minor],
      );
    }
    const next = current.status === 'processed' ? 'processed' : status;
    await client.query('UPDATE billing_refunds SET status = $2, provider_refund_id = COALESCE(provider_refund_id, $3), updated_at = NOW() WHERE id = $1', [refundId, next, providerRefund.id ?? null]);
    return finalizeRefund(client, ctx, refundId);
  });
}

export async function refundPayment(ctx, { paymentId, amountMinor = null, reason, reverseCredits = true, actorUserId }) {
  // Reserve the amount first (row lock) so two admins cannot refund the same money twice.
  const reserved = await withTransaction(ctx.pool, async (client) => {
    const payment = (await client.query('SELECT * FROM billing_payments WHERE id = $1 FOR UPDATE', [paymentId])).rows[0];
    if (!payment) throw new BillingError(404, 'PAYMENT_NOT_FOUND', 'This payment does not exist.');
    if (!['paid', 'partially_refunded'].includes(payment.status) || !payment.provider_payment_id) throw new BillingError(409, 'NOT_REFUNDABLE', 'Only paid payments can be refunded.');
    const remaining = Number(payment.amount_minor) - Number(payment.refunded_minor);
    const amount = amountMinor ?? remaining;
    if (!Number.isSafeInteger(amount) || amount <= 0 || amount > remaining) throw new BillingError(400, 'VALIDATION_ERROR', `Refund between 1 and ${remaining} (minor units).`);
    const refundId = randomUUID();
    await client.query(
      `UPDATE billing_payments SET refunded_minor = refunded_minor + $2,
         status = CASE WHEN refunded_minor + $2 = amount_minor THEN 'refunded' ELSE 'partially_refunded' END, updated_at = NOW() WHERE id = $1`,
      [paymentId, amount],
    );
    await client.query('INSERT INTO billing_refunds (id, payment_id, amount_minor, reason, actor_user_id) VALUES ($1, $2, $3, $4, $5)', [refundId, paymentId, amount, reason, actorUserId]);
    let creditsReversed = 0;
    if (reverseCredits && payment.purpose === 'credit_pack' && payment.credits) {
      const credits = Math.floor((payment.credits * amount) / Number(payment.amount_minor));
      if (credits > 0) {
        const change = await changeCredits(client, { organizationId: payment.organization_id, amount: -credits, reason: 'refund', paymentId, referenceType: 'refund', referenceId: refundId, actorUserId, idempotencyKey: `refund:${refundId}`, clampToBalance: true });
        creditsReversed = change.entry ? -Number(change.entry.amount) : 0;
        await client.query('UPDATE billing_refunds SET credits_reversed = $2 WHERE id = $1', [refundId, creditsReversed]);
      }
    }
    await client.query('INSERT INTO billing_admin_events (id, organization_id, actor_user_id, action, details) VALUES ($1, $2, $3, $4, $5)', [
      randomUUID(), payment.organization_id, actorUserId, 'billing.refund_created',
      JSON.stringify({ paymentId, refundId, amountMinor: amount, currency: payment.currency.trim(), reason, creditsReversed }),
    ]);
    await recordOrganizationEvent(client, { organizationId: payment.organization_id, actorUserId, action: 'billing.refund_created', details: { paymentId, refundId, amountMinor: amount, currency: payment.currency.trim() } });
    return { payment, refundId, amount };
  });
  const { payment, refundId, amount } = reserved;
  const adapter = await adapterFor(ctx, payment.provider);
  let providerRefund;
  try {
    if (payment.provider === 'razorpay') {
      providerRefund = await adapter.refund(payment.provider_payment_id, { amount, notes: { refundId, paymentId }, receipt: refundId });
    } else {
      let intent = payment.provider_refund_ref;
      if (!intent && payment.provider_payment_id.startsWith('in_')) {
        const invoice = await adapter.retrieveInvoice(payment.provider_payment_id);
        intent = idOf(invoice.payments?.data?.find((entry) => entry.payment?.payment_intent)?.payment?.payment_intent ?? invoice.payment_intent);
      }
      if (!intent && payment.provider_payment_id.startsWith('pi_')) intent = payment.provider_payment_id;
      if (!intent) throw new Error('No PaymentIntent for refund');
      providerRefund = await adapter.createRefund({ payment_intent: intent, amount, reason: 'requested_by_customer', metadata: { refundId, paymentId } }, `refund:${refundId}`);
    }
  } catch (error) {
    await applyRefundOutcome(ctx, refundId, { status: 'failed' });
    throw providerFailure(ctx, payment.provider, 'refund.create', error);
  }
  const { refund } = await applyRefundOutcome(ctx, refundId, providerRefund);
  return { refund: { id: refund.id, status: refund.status, amountMinor: Number(refund.amount_minor), creditsReversed: refund.credits_reversed } };
}

// Refund events: update a refund we created, or record one made in the provider dashboard.
async function syncProviderRefund(ctx, provider, { id, status, amount, providerPaymentRef, localRefundId }) {
  let refund = (await ctx.pool.query('SELECT id FROM billing_refunds WHERE provider_refund_id = $1 OR id::text = $2', [id, localRefundId ?? ''])).rows[0];
  if (!refund) {
    const payment = (await ctx.pool.query(
      'SELECT * FROM billing_payments WHERE provider = $1 AND (provider_payment_id = $2 OR provider_refund_ref = $2)',
      [provider, providerPaymentRef],
    )).rows[0];
    if (!payment || refundStatusFromProvider(status) === 'failed') return 'ignored';
    refund = await withTransaction(ctx.pool, async (client) => {
      const locked = (await client.query('SELECT * FROM billing_payments WHERE id = $1 FOR UPDATE', [payment.id])).rows[0];
      const again = (await client.query('SELECT id FROM billing_refunds WHERE provider_refund_id = $1', [id])).rows[0];
      if (again) return again;
      const value = Math.min(Number(amount), Number(locked.amount_minor) - Number(locked.refunded_minor));
      if (value <= 0) return null;
      await client.query(
        `UPDATE billing_payments SET refunded_minor = refunded_minor + $2,
           status = CASE WHEN refunded_minor + $2 = amount_minor THEN 'refunded' ELSE 'partially_refunded' END, updated_at = NOW() WHERE id = $1`,
        [locked.id, value],
      );
      const created = await client.query("INSERT INTO billing_refunds (id, payment_id, amount_minor, provider_refund_id, reason) VALUES ($1, $2, $3, $4, 'Refunded in the provider dashboard') RETURNING id", [randomUUID(), locked.id, value, id]);
      return created.rows[0];
    });
    if (!refund) return 'ignored';
  }
  await applyRefundOutcome(ctx, refund.id, { id, status });
  return 'processed';
}

// ---------------------------------------------------------------- webhooks

export function verifyWebhook(ctx, provider, rawBody, headers) {
  const settings = ctx.config[provider];
  if (!settings?.webhookSecret) return { configured: false };
  if (provider === 'razorpay') {
    return { configured: true, valid: verifyRazorpayWebhook({ rawBody, signature: headers['x-razorpay-signature'], secret: settings.webhookSecret }) };
  }
  return { configured: true, valid: verifyStripeWebhook({ rawBody, header: headers['stripe-signature'], secret: settings.webhookSecret, toleranceSeconds: settings.toleranceSeconds }) };
}

async function dispatchEvent(ctx, provider, payload, eventId) {
  const type = provider === 'razorpay' ? payload.event : payload.type;
  if (provider === 'razorpay') {
    const paymentEntity = payload.payload?.payment?.entity;
    if (type === 'payment.captured' || type === 'order.paid') {
      const orderId = paymentEntity?.order_id ?? payload.payload?.order?.entity?.id;
      const local = orderId ? (await ctx.pool.query("SELECT * FROM billing_payments WHERE provider = 'razorpay' AND provider_order_id = $1", [orderId])).rows[0] : null;
      if (!local || !paymentEntity?.id) return 'ignored';
      await settleRazorpayOrderPayment(ctx, local, paymentEntity.id, eventId);
      return 'processed';
    }
    if (type === 'payment.failed') {
      if (!paymentEntity?.order_id) return 'ignored';
      // A failed attempt does not close the order (the buyer may retry); keep it open unless nothing else succeeds.
      return 'processed';
    }
    if (type?.startsWith('subscription.')) {
      const subscription = payload.payload?.subscription?.entity;
      if (!subscription?.id) return 'ignored';
      const localId = await syncRazorpaySubscription(ctx, subscription.id);
      if (!localId) return 'ignored';
      if (paymentEntity?.id) await recordRazorpaySubscriptionPayment(ctx, localId, paymentEntity, eventId);
      return 'processed';
    }
    if (type?.startsWith('refund.')) {
      const refund = payload.payload?.refund?.entity;
      if (!refund?.id) return 'ignored';
      return syncProviderRefund(ctx, 'razorpay', { id: refund.id, status: type === 'refund.failed' ? 'failed' : refund.status, amount: refund.amount, providerPaymentRef: refund.payment_id, localRefundId: refund.notes?.refundId ?? refund.receipt });
    }
    return 'ignored';
  }
  const object = payload.data?.object ?? {};
  if (type?.startsWith('checkout.session.')) return settleStripeCheckoutSession(ctx, object.id, eventId);
  if (type?.startsWith('customer.subscription.')) return (await syncStripeSubscription(ctx, object.id)) ? 'processed' : 'ignored';
  if (type === 'invoice.paid') return recordStripeInvoice(ctx, object.id, eventId);
  if (type === 'invoice.payment_failed') {
    const remoteSubscriptionId = idOf(object.parent?.subscription_details?.subscription ?? object.subscription);
    if (!remoteSubscriptionId) return 'ignored';
    return (await syncStripeSubscription(ctx, remoteSubscriptionId)) ? 'processed' : 'ignored';
  }
  if (type?.startsWith('refund.')) {
    return syncProviderRefund(ctx, 'stripe', { id: object.id, status: type === 'refund.failed' ? 'failed' : object.status, amount: object.amount, providerPaymentRef: idOf(object.payment_intent), localRefundId: object.metadata?.refundId });
  }
  return 'ignored';
}

async function runEvent(ctx, row) {
  try {
    const outcome = await dispatchEvent(ctx, row.provider, row.payload, row.event_id);
    await ctx.pool.query("UPDATE billing_webhook_events SET status = $2, attempts = attempts + 1, last_error = NULL, processed_at = NOW() WHERE id = $1", [row.id, outcome === 'ignored' ? 'ignored' : 'processed']);
    return outcome;
  } catch (error) {
    const message = (error instanceof BillingError ? `${error.code}: ${error.message}` : 'Processing error').slice(0, 500);
    await ctx.pool.query("UPDATE billing_webhook_events SET status = 'failed', attempts = attempts + 1, last_error = $2 WHERE id = $1", [row.id, message]);
    if (!(error instanceof BillingError)) ctx.logger?.error?.('billing_webhook_failed', { provider: row.provider, eventId: row.event_id, error });
    throw error;
  }
}

// Stores the verified event once per provider event id, then processes it. A duplicate of a processed event is
// acknowledged without work; a duplicate of a failed one is processed again (provider retry).
export async function receiveWebhook(ctx, provider, rawBody, headers) {
  let payload;
  try {
    payload = JSON.parse(rawBody.toString('utf8'));
  } catch {
    throw new BillingError(400, 'INVALID_JSON', 'The webhook body is not JSON.');
  }
  const eventId = provider === 'razorpay'
    ? (typeof headers['x-razorpay-event-id'] === 'string' && headers['x-razorpay-event-id'] ? headers['x-razorpay-event-id'].slice(0, 120) : `body:${bodyDigest(rawBody)}`)
    : String(payload.id ?? `body:${bodyDigest(rawBody)}`).slice(0, 120);
  const eventType = String((provider === 'razorpay' ? payload.event : payload.type) ?? 'unknown').slice(0, 80);
  await ctx.pool.query(
    `INSERT INTO billing_webhook_events (id, provider, event_id, event_type, payload) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (provider, event_id) DO NOTHING`,
    [randomUUID(), provider, eventId, eventType, JSON.stringify(payload)],
  );
  const row = (await ctx.pool.query('SELECT * FROM billing_webhook_events WHERE provider = $1 AND event_id = $2', [provider, eventId])).rows[0];
  if (row.status === 'processed' || row.status === 'ignored') return { duplicate: true, status: row.status };
  const outcome = await runEvent(ctx, row);
  return { duplicate: false, status: outcome };
}

export async function replayWebhookEvent(ctx, eventRowId, actorUserId) {
  const row = (await ctx.pool.query('SELECT * FROM billing_webhook_events WHERE id = $1', [eventRowId])).rows[0];
  if (!row) throw new BillingError(404, 'EVENT_NOT_FOUND', 'This webhook event does not exist.');
  await ctx.pool.query('INSERT INTO billing_admin_events (id, actor_user_id, action, details) VALUES ($1, $2, $3, $4)', [randomUUID(), actorUserId, 'billing.webhook_replayed', JSON.stringify({ eventId: row.event_id, provider: row.provider, eventType: row.event_type })]);
  return { status: await runEvent(ctx, row) };
}

// ---------------------------------------------------------------- enforcement hooks (no-ops while switches are off)

// Called inside the offer-submission transaction after the offer row is written. With subscriptions on, a plan's
// maxOffersPerMonth applies; with credits on, each new offer spends `credits_per_offer` credits.
export async function applyOfferBillingRules(client, { organizationId, offerId, actorUserId }) {
  const [subscriptionsOn, creditsOn] = await Promise.all([
    getSetting(client, 'monetization_subscriptions_enabled'),
    getSetting(client, 'monetization_credits_enabled'),
  ]);
  if (!subscriptionsOn && !creditsOn) return { ok: true };
  if (subscriptionsOn) {
    const entitlement = await currentEntitlement(client, organizationId);
    const limit = entitlement?.features?.maxOffersPerMonth;
    if (limit) {
      const used = await client.query(
        "SELECT COUNT(*) AS total FROM offers WHERE seller_organization_id = $1 AND id <> $2 AND created_at >= date_trunc('month', NOW())",
        [organizationId, offerId],
      );
      if (Number(used.rows[0].total) >= limit) {
        return { ok: false, status: 402, code: 'PLAN_LIMIT_REACHED', message: `Your ${entitlement.name} plan allows ${limit} offers per month. Upgrade in Billing to send more.` };
      }
    }
  }
  if (creditsOn) {
    const cost = await getSetting(client, 'credits_per_offer');
    if (cost > 0) {
      try {
        await changeCredits(client, { organizationId, amount: -cost, reason: 'spend_offer', referenceType: 'offer', referenceId: offerId, actorUserId, idempotencyKey: `offer:${offerId}` });
      } catch (error) {
        if (error instanceof BillingError) return { ok: false, status: error.status, code: error.code, message: error.message };
        throw error;
      }
    }
  }
  return { ok: true };
}

// Production refuses to start with a monetization switch on and billing not configured; otherwise nothing.
export async function billingStartupProblems(pool, billingSettings) {
  if (!billingSettings.production) return [];
  const switches = await billingSwitches(pool).catch(() => ({ any: false }));
  return switches.any ? billingReadinessProblems(billingSettings) : [];
}

// Whether paid featured listings affect ranking (false while the switch is off).
export async function featuredListingsActive(db) {
  return getSetting(db, 'monetization_featured_listings_enabled');
}
