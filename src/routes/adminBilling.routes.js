import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { requireCsrf } from './auth.routes.js';
import { sendBillingError, sendInvoiceDocument } from './billing.routes.js';
import { billingReadinessProblems } from '../services/billing/config.js';
import {
  catalogItemInputSchema, createCatalogItem, createPlan, listCatalogItems, listPlans, planInputSchema, planUpdateSchema, updateCatalogItem, updatePlan,
} from '../services/billing/catalog.js';
import { BillingError, changeCredits, creditBalance, listCreditLedger, withTransaction } from '../services/billing/credits.js';
import { invoiceSummary } from '../services/billing/invoices.js';
import { refundPayment, replayWebhookEvent } from '../services/billing/service.js';
import { recordOrganizationEvent } from '../services/organizationAudit.js';

function fail(response, status, code, message) {
  return response.status(status).json({ error: { code, message } });
}

const monetizationSwitches = new Set(['monetization_subscriptions_enabled', 'monetization_credits_enabled', 'monetization_featured_listings_enabled']);
const creditChangeSchema = z.object({
  amount: z.number().int().min(-1000000).max(1000000).refine((value) => value !== 0, 'Use a non-zero amount.'),
  reason: z.enum(['admin_grant', 'admin_adjustment']).default('admin_grant'),
  note: z.string().trim().min(5).max(500),
}).strict();
const refundSchema = z.object({
  amountMinor: z.number().int().positive().nullable().optional(),
  reason: z.string().trim().min(5).max(500),
  reverseCredits: z.boolean().default(true),
}).strict();
const providerSchema = z.object({ provider: z.enum(['razorpay', 'stripe']).nullable(), currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/).nullable().optional() }).strict();
const listSchema = z.object({
  organizationId: z.uuid().optional(),
  status: z.string().trim().max(20).optional(),
  provider: z.enum(['razorpay', 'stripe']).optional(),
  page: z.coerce.number().int().positive().max(10000).default(1),
});
const PAGE_SIZE = 50;

async function recordAdminEvent(client, { organizationId = null, actorUserId, action, details }) {
  await client.query('INSERT INTO billing_admin_events (id, organization_id, actor_user_id, action, details) VALUES ($1, $2, $3, $4, $5)', [randomUUID(), organizationId, actorUserId, action, JSON.stringify(details)]);
}

// Admin billing tools stay available while the switches are off so plans can be prepared before launch.
export function registerBillingAdminRoutes(router, billing) {
  const { pool } = billing;

  // Production refuses to switch charging on until providers, webhooks and invoice details are configured.
  router.put('/settings/:key', (request, response, next) => {
    if (!monetizationSwitches.has(request.params.key) || request.body?.value !== true || !billing.config.production) return next();
    const problems = billingReadinessProblems(billing.config);
    if (!problems.length) return next();
    return response.status(409).json({ error: { code: 'BILLING_NOT_READY', message: `Billing is not configured: ${problems.join(' ')}` } });
  });

  router.get('/billing/readiness', (_request, response) => {
    const problems = billingReadinessProblems(billing.config);
    return response.json({
      ready: problems.length === 0, problems,
      providers: {
        inr: billing.config.providerForInr, other: billing.config.providerDefault,
        razorpay: { keys: Boolean(billing.config.razorpay), webhook: Boolean(billing.config.razorpay?.webhookSecret) },
        stripe: { keys: Boolean(billing.config.stripe), webhook: Boolean(billing.config.stripe?.webhookSecret), apiVersion: billing.config.stripe?.apiVersion ?? null },
      },
      gstRateBps: billing.config.gstRateBps, sellerGstin: billing.config.seller.gstin, sellerStateCode: billing.config.seller.stateCode,
    });
  });

  router.get('/billing/plans', async (_request, response, next) => {
    try {
      return response.json({ plans: await listPlans(pool), catalog: await listCatalogItems(pool) });
    } catch (error) {
      return next(error);
    }
  });

  const mutate = (schema, action) => async (request, response, next) => {
    const parsed = schema.safeParse(request.body ?? {});
    if (!parsed.success) return fail(response, 400, 'VALIDATION_ERROR', parsed.error.issues[0]?.message ?? 'Check the details.');
    try {
      return response.json(await withTransaction(pool, (client) => action(client, request, parsed.data)));
    } catch (error) {
      return sendBillingError(response, next, error);
    }
  };
  const uuidParam = (name) => (request, response, next) => (z.uuid().safeParse(request.params[name]).success ? next() : fail(response, 404, 'NOT_FOUND', 'The requested resource was not found.'));

  router.post('/billing/plans', requireCsrf, mutate(planInputSchema, async (client, request, input) => {
    const plan = await createPlan(client, input);
    await recordAdminEvent(client, { actorUserId: request.auth.user_id, action: 'billing.plan_created', details: { plan } });
    return { plan };
  }));
  router.patch('/billing/plans/:planId', requireCsrf, uuidParam('planId'), mutate(planUpdateSchema, async (client, request, input) => {
    const plan = await updatePlan(client, request.params.planId, input);
    await recordAdminEvent(client, { actorUserId: request.auth.user_id, action: 'billing.plan_updated', details: { changes: input, plan } });
    return { plan };
  }));
  router.post('/billing/catalog', requireCsrf, mutate(catalogItemInputSchema, async (client, request, input) => {
    const item = await createCatalogItem(client, input);
    await recordAdminEvent(client, { actorUserId: request.auth.user_id, action: 'billing.catalog_item_created', details: { item } });
    return { item };
  }));
  router.patch('/billing/catalog/:itemId', requireCsrf, uuidParam('itemId'), mutate(z.record(z.string(), z.unknown()), async (client, request, input) => {
    const { kind: _kind, code: _code, ...changes } = input;
    const item = await updateCatalogItem(client, request.params.itemId, changes);
    await recordAdminEvent(client, { actorUserId: request.auth.user_id, action: 'billing.catalog_item_updated', details: { changes, item } });
    return { item };
  }));

  router.get('/billing/organizations/:organizationId/credits', uuidParam('organizationId'), async (request, response, next) => {
    try {
      return response.json({ balance: await creditBalance(pool, request.params.organizationId), entries: await listCreditLedger(pool, request.params.organizationId, 200) });
    } catch (error) {
      return next(error);
    }
  });

  router.post('/billing/organizations/:organizationId/credits', requireCsrf, uuidParam('organizationId'), mutate(creditChangeSchema, async (client, request, input) => {
    const organizationId = request.params.organizationId;
    const exists = await client.query('SELECT 1 FROM organizations WHERE id = $1', [organizationId]);
    if (!exists.rowCount) throw new BillingError(404, 'ORGANIZATION_NOT_FOUND', 'This organization could not be found.');
    const result = await changeCredits(client, { organizationId, amount: input.amount, reason: input.reason, actorUserId: request.auth.user_id, note: input.note, referenceType: 'admin' });
    const details = { amount: input.amount, reason: input.reason, note: input.note, balance: result.balance };
    await recordAdminEvent(client, { organizationId, actorUserId: request.auth.user_id, action: 'billing.credits_changed', details });
    await recordOrganizationEvent(client, { organizationId, actorUserId: request.auth.user_id, action: 'billing.credits_changed', details });
    return { balance: result.balance };
  }));

  router.put('/billing/organizations/:organizationId/provider', requireCsrf, uuidParam('organizationId'), mutate(providerSchema, async (client, request, input) => {
    const organizationId = request.params.organizationId;
    await client.query(
      `INSERT INTO billing_profiles (organization_id, preferred_provider, currency) VALUES ($1, $2, $3)
       ON CONFLICT (organization_id) DO UPDATE SET preferred_provider = EXCLUDED.preferred_provider,
         currency = COALESCE(EXCLUDED.currency, billing_profiles.currency), updated_at = NOW()`,
      [organizationId, input.provider, input.currency ?? null],
    );
    await recordAdminEvent(client, { organizationId, actorUserId: request.auth.user_id, action: 'billing.provider_set', details: input });
    return { provider: input.provider, currency: input.currency ?? null };
  }));

  router.get('/billing/payments', async (request, response, next) => {
    const parsed = listSchema.safeParse(request.query);
    if (!parsed.success) return fail(response, 400, 'VALIDATION_ERROR', 'Use valid filters.');
    const input = parsed.data;
    try {
      const result = await pool.query(
        `SELECT payment.*, organization.name AS organization_name, invoice.id AS invoice_id, COUNT(*) OVER() AS total
         FROM billing_payments payment JOIN organizations organization ON organization.id = payment.organization_id
         LEFT JOIN billing_invoices invoice ON invoice.payment_id = payment.id AND invoice.document_type = 'invoice'
         WHERE ($1::uuid IS NULL OR payment.organization_id = $1) AND ($2::text IS NULL OR payment.status = $2) AND ($3::text IS NULL OR payment.provider = $3)
         ORDER BY payment.created_at DESC, payment.id DESC LIMIT $4 OFFSET $5`,
        [input.organizationId ?? null, input.status ?? null, input.provider ?? null, PAGE_SIZE, (input.page - 1) * PAGE_SIZE],
      );
      return response.json({
        payments: result.rows.map((row) => ({
          id: row.id, organizationId: row.organization_id, organizationName: row.organization_name, provider: row.provider, purpose: row.purpose,
          status: row.status, description: row.description, currency: row.currency.trim(), amountMinor: Number(row.amount_minor),
          refundedMinor: Number(row.refunded_minor), providerPaymentId: row.provider_payment_id, createdAt: row.created_at, paidAt: row.paid_at, invoiceId: row.invoice_id,
        })),
        total: Number(result.rows[0]?.total ?? 0), page: input.page, pageSize: PAGE_SIZE,
      });
    } catch (error) {
      return next(error);
    }
  });

  router.post('/billing/payments/:paymentId/refund', requireCsrf, uuidParam('paymentId'), async (request, response, next) => {
    const parsed = refundSchema.safeParse(request.body ?? {});
    if (!parsed.success) return fail(response, 400, 'VALIDATION_ERROR', 'Give a reason (5-500 characters) and an optional amount in minor units.');
    try {
      return response.json(await refundPayment(billing, { paymentId: request.params.paymentId, amountMinor: parsed.data.amountMinor ?? null, reason: parsed.data.reason, reverseCredits: parsed.data.reverseCredits, actorUserId: request.auth.user_id }));
    } catch (error) {
      return sendBillingError(response, next, error);
    }
  });

  router.get('/billing/invoices', async (request, response, next) => {
    const parsed = listSchema.safeParse(request.query);
    if (!parsed.success) return fail(response, 400, 'VALIDATION_ERROR', 'Use valid filters.');
    try {
      const result = await pool.query(
        `SELECT invoice.*, organization.name AS organization_name FROM billing_invoices invoice JOIN organizations organization ON organization.id = invoice.organization_id
         WHERE ($1::uuid IS NULL OR invoice.organization_id = $1) ORDER BY invoice.issued_at DESC, invoice.id DESC LIMIT $2 OFFSET $3`,
        [parsed.data.organizationId ?? null, PAGE_SIZE, (parsed.data.page - 1) * PAGE_SIZE],
      );
      return response.json({ invoices: result.rows.map((row) => ({ ...invoiceSummary(row), organizationName: row.organization_name })) });
    } catch (error) {
      return next(error);
    }
  });

  router.get('/billing/invoices/:invoiceId/document', uuidParam('invoiceId'), async (request, response, next) => {
    try {
      const result = await pool.query('SELECT * FROM billing_invoices WHERE id = $1', [request.params.invoiceId]);
      if (!result.rowCount) return fail(response, 404, 'NOT_FOUND', 'The requested resource was not found.');
      return sendInvoiceDocument(response, result.rows[0]);
    } catch (error) {
      return next(error);
    }
  });

  router.get('/billing/webhook-events', async (request, response, next) => {
    const parsed = listSchema.safeParse(request.query);
    if (!parsed.success) return fail(response, 400, 'VALIDATION_ERROR', 'Use valid filters.');
    try {
      const result = await pool.query(
        `SELECT id, provider, event_id, event_type, status, attempts, last_error, received_at, processed_at FROM billing_webhook_events
         WHERE ($1::text IS NULL OR status = $1) AND ($2::text IS NULL OR provider = $2) ORDER BY received_at DESC, id DESC LIMIT $3 OFFSET $4`,
        [parsed.data.status ?? null, parsed.data.provider ?? null, PAGE_SIZE, (parsed.data.page - 1) * PAGE_SIZE],
      );
      return response.json({
        events: result.rows.map((row) => ({
          id: row.id, provider: row.provider, eventId: row.event_id, eventType: row.event_type, status: row.status, attempts: row.attempts,
          lastError: row.last_error, receivedAt: row.received_at, processedAt: row.processed_at,
        })),
      });
    } catch (error) {
      return next(error);
    }
  });

  router.post('/billing/webhook-events/:eventId/replay', requireCsrf, uuidParam('eventId'), async (request, response, next) => {
    try {
      return response.json(await replayWebhookEvent(billing, request.params.eventId, request.auth.user_id));
    } catch (error) {
      return sendBillingError(response, next, error);
    }
  });
}
