import express, { Router } from 'express';
import { z } from 'zod';
import { loadSession, requireActiveAccount, requireCsrf, requireMfaForPlatformAdmin } from './auth.routes.js';
import { billingSwitches, listCatalogItems, listPlans, planMatchesOrganization, quote } from '../services/billing/catalog.js';
import { BillingError, creditBalance, listCreditLedger } from '../services/billing/credits.js';
import { invoiceSummary, renderInvoiceHtml } from '../services/billing/invoices.js';
import {
  billingContextFor, cancelSubscription, changeSubscriptionPlan, confirmRazorpayCheckout, confirmRazorpaySubscription, confirmStripeCheckout,
  createPortalSession, currentSubscription, getBillingProfile, paymentStatus, receiveWebhook, resumeSubscription, startCheckout, startSubscription, verifyWebhook,
} from '../services/billing/service.js';

function fail(response, status, code, message, details) {
  return response.status(status).json({ error: { code, message, ...(details ? { details } : {}) } });
}

const notFound = (response) => fail(response, 404, 'NOT_FOUND', 'The requested resource was not found.');

export function sendBillingError(response, next, error) {
  if (error instanceof BillingError) return fail(response, error.status, error.code, error.message);
  return next(error);
}

const profileSchema = z.object({
  legalName: z.string().trim().min(2).max(200).nullable().optional(),
  gstin: z.string().trim().toUpperCase().regex(/^[0-9]{2}[A-Z0-9]{13}$/, 'Enter a 15-character GSTIN.').nullable().optional().or(z.literal('').transform(() => null)),
  stateCode: z.string().trim().regex(/^[0-9]{2}$/, 'Use the 2-digit GST state code.').nullable().optional().or(z.literal('').transform(() => null)),
  address: z.string().trim().max(500).nullable().optional(),
  billingEmail: z.email().max(254).nullable().optional().or(z.literal('').transform(() => null)),
}).strict();
const checkoutSchema = z.object({ kind: z.enum(['credit_pack', 'featured_listing']), code: z.string().trim().min(2).max(40) }).strict();
const planCodeSchema = z.object({ planCode: z.string().trim().min(2).max(40) }).strict();
const razorpayPaymentSchema = z.object({
  razorpay_order_id: z.string().trim().min(1).max(80), razorpay_payment_id: z.string().trim().min(1).max(80), razorpay_signature: z.string().trim().min(1).max(256),
});
const razorpaySubscriptionSchema = z.object({
  razorpay_subscription_id: z.string().trim().min(1).max(80), razorpay_payment_id: z.string().trim().min(1).max(80), razorpay_signature: z.string().trim().min(1).max(256),
});
const cancelSchema = z.object({ atPeriodEnd: z.boolean().default(true) }).strict();
const referenceSchema = z.object({ reference: z.uuid() }).strict();

function profileDto(profile) {
  return profile ? {
    legalName: profile.legal_name, gstin: profile.gstin, stateCode: profile.state_code, address: profile.address,
    billingEmail: profile.billing_email, currency: profile.currency?.trim() ?? null, hasStripeCustomer: Boolean(profile.stripe_customer_id),
  } : null;
}

function paymentDto(row) {
  return {
    id: row.id, provider: row.provider, purpose: row.purpose, status: row.status, description: row.description, currency: row.currency.trim(),
    subtotalMinor: Number(row.subtotal_minor), taxMinor: Number(row.tax_minor), amountMinor: Number(row.amount_minor), refundedMinor: Number(row.refunded_minor),
    createdAt: row.created_at, paidAt: row.paid_at, invoiceId: row.invoice_id ?? null, organizationId: row.organization_id, organizationName: row.organization_name,
  };
}

// Provider webhooks need the raw bytes for signature checks, so this router is mounted before express.json().
// Webhooks answer 404 until the provider's webhook secret is configured; afterwards they are processed even if a
// switch is later turned off, so money already taken is never lost.
export function createBillingWebhookRouter({ billing }) {
  const router = Router();
  router.use(express.raw({ type: () => true, limit: '512kb' }));
  for (const provider of ['razorpay', 'stripe']) {
    router.post(`/${provider}`, async (request, response, next) => {
      if (!billing.pool) return fail(response, 503, 'DATABASE_NOT_CONFIGURED', 'Billing is unavailable.');
      const rawBody = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
      const verification = verifyWebhook(billing, provider, rawBody, request.headers);
      if (!verification.configured) return notFound(response);
      if (!verification.valid) return fail(response, 400, 'INVALID_SIGNATURE', 'The webhook signature is not valid.');
      try {
        const result = await receiveWebhook(billing, provider, rawBody, request.headers);
        return response.status(200).json({ received: true, duplicate: result.duplicate });
      } catch (error) {
        // 4xx tells the provider not to retry (bad payload); 5xx asks it to retry later.
        if (error instanceof BillingError && error.status < 500 && error.code === 'INVALID_JSON') return fail(response, 400, error.code, error.message);
        if (error instanceof BillingError) return fail(response, 503, 'WEBHOOK_RETRY', 'The event could not be processed yet.');
        return next(error);
      }
    });
  }
  return router;
}

export function createBillingRouter({ billing }) {
  const { pool } = billing;
  const router = Router();
  router.use((request, response, next) => loadSession(pool, request, response, next));
  router.use(requireMfaForPlatformAdmin);
  router.use((request, response, next) => requireActiveAccount(pool, request, response, next));
  // Everything below is hidden (404) while all monetization switches are off.
  router.use(async (request, response, next) => {
    try {
      request.billingSwitches = await billingSwitches(pool);
      return request.billingSwitches.any ? next() : notFound(response);
    } catch (error) {
      return next(error);
    }
  });
  const canManage = (request) => ['owner', 'admin'].includes(request.auth.access_role);

  router.get('/status', async (request, response, next) => {
    try {
      const context = await billingContextFor(billing, request.auth.organization_id);
      return response.json({
        enabled: { subscriptions: request.billingSwitches.subscriptions, credits: request.billingSwitches.credits, featuredListings: request.billingSwitches.featuredListings },
        canManage: canManage(request), currency: context.currency, provider: context.provider, checkoutAvailable: context.checkoutAvailable,
      });
    } catch (error) {
      return next(error);
    }
  });

  // Billing details and purchases are for owners and managers only.
  router.use((request, response, next) => (canManage(request) ? next() : fail(response, 403, 'PERMISSION_DENIED', 'Only owners and managers can manage billing.')));

  router.get('/overview', async (request, response, next) => {
    try {
      const switches = request.billingSwitches;
      const organizationId = request.auth.organization_id;
      const context = await billingContextFor(billing, organizationId);
      const priceFor = (net) => (net ? quote(billing.config, net, context.currency) : null);
      const plans = switches.subscriptions
        ? (await listPlans(pool, { activeOnly: true })).filter((plan) => planMatchesOrganization(plan, request.auth.business_type)).map((plan) => {
          const price = priceFor(plan.prices.find((item) => item.currency === context.currency)?.amountMinor);
          return { code: plan.code, name: plan.name, description: plan.description, interval: plan.interval, features: plan.features, price };
        }).filter((plan) => plan.price)
        : [];
      const catalog = await listCatalogItems(pool, { activeOnly: true });
      const isSeller = ['dmc', 'hotelier'].includes(request.auth.business_type);
      const offer = (kind) => catalog.filter((item) => item.kind === kind && item.prices[context.currency])
        .map((item) => ({ code: item.code, name: item.name, credits: item.credits, durationDays: item.durationDays, price: priceFor(item.prices[context.currency]) }));
      const featured = switches.featuredListings && isSeller
        ? (await pool.query('SELECT starts_at, ends_at FROM billing_featured_listings WHERE organization_id = $1 AND canceled_at IS NULL AND ends_at > NOW() ORDER BY starts_at', [organizationId])).rows
        : [];
      return response.json({
        currency: context.currency, provider: context.provider, checkoutAvailable: context.checkoutAvailable,
        enabled: { subscriptions: switches.subscriptions, credits: switches.credits, featuredListings: switches.featuredListings && isSeller },
        profile: profileDto(context.profile),
        subscription: switches.subscriptions ? await currentSubscription(pool, organizationId) : null,
        plans,
        credits: switches.credits ? { balance: await creditBalance(pool, organizationId), packs: offer('credit_pack') } : null,
        featuredListings: switches.featuredListings && isSeller
          ? { options: offer('featured_listing'), periods: featured.map((row) => ({ startsAt: row.starts_at, endsAt: row.ends_at })) }
          : null,
      });
    } catch (error) {
      return next(error);
    }
  });

  router.put('/profile', requireCsrf, async (request, response, next) => {
    const parsed = profileSchema.safeParse(request.body);
    if (!parsed.success) return fail(response, 400, 'VALIDATION_ERROR', parsed.error.issues[0]?.message ?? 'Check the billing details.');
    const input = parsed.data;
    try {
      const current = await getBillingProfile(pool, request.auth.organization_id);
      const value = (key, column) => (input[key] !== undefined ? input[key] : (current?.[column] ?? null));
      const gstin = value('gstin', 'gstin');
      const stateCode = gstin ? gstin.slice(0, 2) : value('stateCode', 'state_code');
      await pool.query(
        `INSERT INTO billing_profiles (organization_id, legal_name, gstin, state_code, address, billing_email) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (organization_id) DO UPDATE SET legal_name = EXCLUDED.legal_name, gstin = EXCLUDED.gstin, state_code = EXCLUDED.state_code,
           address = EXCLUDED.address, billing_email = EXCLUDED.billing_email, updated_at = NOW()`,
        [request.auth.organization_id, value('legalName', 'legal_name'), gstin, stateCode, value('address', 'address'), value('billingEmail', 'billing_email')],
      );
      return response.json({ profile: profileDto(await getBillingProfile(pool, request.auth.organization_id)) });
    } catch (error) {
      return next(error);
    }
  });

  const handle = (schema, action) => async (request, response, next) => {
    const parsed = schema ? schema.safeParse(request.body ?? {}) : { success: true, data: {} };
    if (!parsed.success) return fail(response, 400, 'VALIDATION_ERROR', 'Check the request details.');
    try {
      return response.json(await action(request, parsed.data));
    } catch (error) {
      return sendBillingError(response, next, error);
    }
  };
  const requireSwitch = (key) => (request, response, next) => (request.billingSwitches[key] ? next() : notFound(response));

  // The client sends only what to buy; the amount always comes from the stored price.
  router.post('/checkout', requireCsrf, handle(checkoutSchema, (request, input) => startCheckout(billing, request.auth, input)));
  router.post('/razorpay/verify', requireCsrf, handle(razorpayPaymentSchema, (request, input) => confirmRazorpayCheckout(billing, request.auth, {
    orderId: input.razorpay_order_id, paymentId: input.razorpay_payment_id, signature: input.razorpay_signature,
  })));
  router.post('/stripe/confirm', requireCsrf, handle(referenceSchema, (request, input) => confirmStripeCheckout(billing, request.auth, input)));
  router.get('/payments/:paymentId/status', async (request, response, next) => {
    if (!z.uuid().safeParse(request.params.paymentId).success) return notFound(response);
    try {
      return response.json(await paymentStatus(pool, request.auth.organization_id, request.params.paymentId));
    } catch (error) {
      return sendBillingError(response, next, error);
    }
  });

  router.post('/subscription', requireCsrf, requireSwitch('subscriptions'), handle(planCodeSchema, (request, input) => startSubscription(billing, request.auth, input)));
  router.post('/subscription/razorpay/verify', requireCsrf, requireSwitch('subscriptions'), handle(razorpaySubscriptionSchema, (request, input) => confirmRazorpaySubscription(billing, request.auth, {
    subscriptionId: input.razorpay_subscription_id, paymentId: input.razorpay_payment_id, signature: input.razorpay_signature,
  })));
  router.post('/subscription/cancel', requireCsrf, requireSwitch('subscriptions'), handle(cancelSchema, (request, input) => cancelSubscription(billing, request.auth, input)));
  router.post('/subscription/resume', requireCsrf, requireSwitch('subscriptions'), handle(null, (request) => resumeSubscription(billing, request.auth)));
  router.post('/subscription/change', requireCsrf, requireSwitch('subscriptions'), handle(planCodeSchema, (request, input) => changeSubscriptionPlan(billing, request.auth, input)));
  router.post('/portal', requireCsrf, handle(null, (request) => createPortalSession(billing, request.auth)));

  router.get('/payments', async (request, response, next) => {
    try {
      const result = await pool.query(
        `SELECT payment.*, invoice.id AS invoice_id FROM billing_payments payment
         LEFT JOIN billing_invoices invoice ON invoice.payment_id = payment.id AND invoice.document_type = 'invoice'
         WHERE payment.organization_id = $1 AND payment.status <> 'created' ORDER BY payment.created_at DESC LIMIT 100`,
        [request.auth.organization_id],
      );
      return response.json({ payments: result.rows.map(paymentDto) });
    } catch (error) {
      return next(error);
    }
  });

  router.get('/credits/ledger', requireSwitch('credits'), async (request, response, next) => {
    try {
      return response.json({ balance: await creditBalance(pool, request.auth.organization_id), entries: await listCreditLedger(pool, request.auth.organization_id) });
    } catch (error) {
      return next(error);
    }
  });

  router.get('/invoices', async (request, response, next) => {
    try {
      const result = await pool.query('SELECT * FROM billing_invoices WHERE organization_id = $1 ORDER BY issued_at DESC, sequence_number DESC LIMIT 200', [request.auth.organization_id]);
      return response.json({ invoices: result.rows.map(invoiceSummary) });
    } catch (error) {
      return next(error);
    }
  });

  router.get('/invoices/:invoiceId/document', async (request, response, next) => {
    if (!z.uuid().safeParse(request.params.invoiceId).success) return notFound(response);
    try {
      const result = await pool.query('SELECT * FROM billing_invoices WHERE id = $1 AND organization_id = $2', [request.params.invoiceId, request.auth.organization_id]);
      if (!result.rowCount) return notFound(response);
      return sendInvoiceDocument(response, result.rows[0]);
    } catch (error) {
      return next(error);
    }
  });

  return router;
}

export function sendInvoiceDocument(response, row) {
  response.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'");
  response.set('Cache-Control', 'private, no-store');
  response.type('html');
  return response.send(renderInvoiceHtml(row));
}
