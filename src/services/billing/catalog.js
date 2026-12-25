import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { isCurrencyCode } from '../../config/index.js';
import { getSetting } from '../platformSettings.js';
import { BillingError } from './credits.js';
import { priceWithTax } from './tax.js';

const codeSchema = z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9_-]{1,39}$/, 'Use 2-40 lowercase letters, digits, - or _.');
const currencySchema = z.string().trim().toUpperCase().refine(isCurrencyCode, 'Use an ISO currency code.');
const minorSchema = z.number().int().min(100).max(100000000000);

export const planInputSchema = z.object({
  code: codeSchema,
  name: z.string().trim().min(2).max(120),
  description: z.string().trim().max(1000).default(''),
  interval: z.enum(['month', 'year']),
  audience: z.enum(['all', 'agency', 'seller', 'dmc', 'hotelier']).default('seller'),
  features: z.object({
    monthlyCredits: z.number().int().min(0).max(100000).default(0),
    maxOffersPerMonth: z.number().int().min(1).max(100000).nullable().default(null),
  }).strict().default({ monthlyCredits: 0, maxOffersPerMonth: null }),
  prices: z.array(z.object({ currency: currencySchema, amountMinor: minorSchema })).min(1).max(20)
    .refine((prices) => new Set(prices.map((price) => price.currency)).size === prices.length, 'Each currency can have one price.'),
  active: z.boolean().default(true),
  sortOrder: z.number().int().min(0).max(1000).default(0),
});
export const planUpdateSchema = planInputSchema.omit({ code: true }).partial();

export const catalogItemInputSchema = z.object({
  kind: z.enum(['credit_pack', 'featured_listing']),
  code: codeSchema,
  name: z.string().trim().min(2).max(120),
  credits: z.number().int().min(1).max(100000).nullable().default(null),
  durationDays: z.number().int().min(1).max(366).nullable().default(null),
  prices: z.record(currencySchema, minorSchema).refine((prices) => Object.keys(prices).length > 0 && Object.keys(prices).length <= 20, 'Give 1-20 prices.'),
  active: z.boolean().default(true),
  sortOrder: z.number().int().min(0).max(1000).default(0),
}).superRefine((item, context) => {
  if (item.kind === 'credit_pack' && (!item.credits || item.durationDays)) context.addIssue({ code: 'custom', message: 'A credit pack needs credits and no duration.' });
  if (item.kind === 'featured_listing' && (!item.durationDays || item.credits)) context.addIssue({ code: 'custom', message: 'A featured listing needs a duration in days and no credits.' });
});

function planFromRows(row, prices) {
  return {
    id: row.id, code: row.code, name: row.name, description: row.description, interval: row.billing_interval,
    audience: row.audience, features: { monthlyCredits: 0, maxOffersPerMonth: null, ...row.features }, active: row.active, sortOrder: row.sort_order,
    prices: prices.filter((price) => price.plan_id === row.id).map((price) => ({
      currency: price.currency.trim(), amountMinor: Number(price.amount_minor),
      razorpayPlanId: price.razorpay_plan_id, stripePriceId: price.stripe_price_id,
    })),
    updatedAt: row.updated_at,
  };
}

export async function listPlans(db, { activeOnly = false } = {}) {
  const plans = await db.query(`SELECT * FROM billing_plans ${activeOnly ? 'WHERE active' : ''} ORDER BY sort_order, name, id`);
  const prices = await db.query('SELECT * FROM billing_plan_prices WHERE plan_id = ANY($1::uuid[])', [plans.rows.map((row) => row.id)]);
  return plans.rows.map((row) => planFromRows(row, prices.rows));
}

export async function getPlan(db, { id = null, code = null }) {
  const plan = await db.query('SELECT * FROM billing_plans WHERE ($1::uuid IS NOT NULL AND id = $1) OR ($2::text IS NOT NULL AND code = $2)', [id, code]);
  if (!plan.rowCount) return null;
  const prices = await db.query('SELECT * FROM billing_plan_prices WHERE plan_id = $1', [plan.rows[0].id]);
  return planFromRows(plan.rows[0], prices.rows);
}

async function replacePlanPrices(client, planId, prices) {
  const existing = await client.query('SELECT currency, amount_minor FROM billing_plan_prices WHERE plan_id = $1', [planId]);
  const keep = new Set(prices.map((price) => price.currency));
  for (const row of existing.rows) {
    if (!keep.has(row.currency.trim())) await client.query('DELETE FROM billing_plan_prices WHERE plan_id = $1 AND currency = $2', [planId, row.currency]);
  }
  for (const price of prices) {
    // Provider plans/prices are immutable: a new amount drops the old provider ids so new ones get created.
    await client.query(
      `INSERT INTO billing_plan_prices (plan_id, currency, amount_minor) VALUES ($1, $2, $3)
       ON CONFLICT (plan_id, currency) DO UPDATE SET amount_minor = EXCLUDED.amount_minor,
         razorpay_plan_id = CASE WHEN billing_plan_prices.amount_minor = EXCLUDED.amount_minor THEN billing_plan_prices.razorpay_plan_id END,
         stripe_price_id = CASE WHEN billing_plan_prices.amount_minor = EXCLUDED.amount_minor THEN billing_plan_prices.stripe_price_id END,
         provider_amount_minor = CASE WHEN billing_plan_prices.amount_minor = EXCLUDED.amount_minor THEN billing_plan_prices.provider_amount_minor END`,
      [planId, price.currency, price.amountMinor],
    );
  }
}

export async function createPlan(client, input) {
  const duplicate = await client.query('SELECT 1 FROM billing_plans WHERE code = $1', [input.code]);
  if (duplicate.rowCount) throw new BillingError(409, 'PLAN_CODE_TAKEN', 'A plan with this code already exists.');
  const id = randomUUID();
  await client.query(
    `INSERT INTO billing_plans (id, code, name, description, billing_interval, audience, features, active, sort_order)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [id, input.code, input.name, input.description, input.interval, input.audience, JSON.stringify(input.features), input.active, input.sortOrder],
  );
  await replacePlanPrices(client, id, input.prices);
  return getPlan(client, { id });
}

export async function updatePlan(client, id, input) {
  const current = await client.query('SELECT * FROM billing_plans WHERE id = $1 FOR UPDATE', [id]);
  if (!current.rowCount) throw new BillingError(404, 'PLAN_NOT_FOUND', 'This plan does not exist.');
  const row = current.rows[0];
  if (input.interval && input.interval !== row.billing_interval) {
    const used = await client.query('SELECT 1 FROM billing_subscriptions WHERE plan_id = $1 LIMIT 1', [id]);
    if (used.rowCount) throw new BillingError(409, 'PLAN_IN_USE', 'The billing interval cannot change once organizations have subscribed. Create a new plan instead.');
  }
  await client.query(
    `UPDATE billing_plans SET name = $2, description = $3, billing_interval = $4, audience = $5, features = $6, active = $7, sort_order = $8, updated_at = NOW()
     WHERE id = $1`,
    [id, input.name ?? row.name, input.description ?? row.description, input.interval ?? row.billing_interval, input.audience ?? row.audience,
      JSON.stringify(input.features ?? row.features), input.active ?? row.active, input.sortOrder ?? row.sort_order],
  );
  if (input.prices) {
    if (input.interval && input.interval !== row.billing_interval) {
      await client.query('UPDATE billing_plan_prices SET razorpay_plan_id = NULL, stripe_price_id = NULL, provider_amount_minor = NULL WHERE plan_id = $1', [id]);
    }
    await replacePlanPrices(client, id, input.prices);
  }
  return getPlan(client, { id });
}

function catalogItemFromRow(row) {
  return {
    id: row.id, kind: row.kind, code: row.code, name: row.name, credits: row.credits, durationDays: row.duration_days,
    prices: Object.fromEntries(Object.entries(row.prices ?? {}).map(([currency, amount]) => [currency, Number(amount)])),
    active: row.active, sortOrder: row.sort_order, updatedAt: row.updated_at,
  };
}

export async function listCatalogItems(db, { activeOnly = false, kind = null } = {}) {
  const result = await db.query(
    `SELECT * FROM billing_catalog_items WHERE (NOT $1::boolean OR active) AND ($2::text IS NULL OR kind = $2) ORDER BY kind, sort_order, name, id`,
    [activeOnly, kind],
  );
  return result.rows.map(catalogItemFromRow);
}

export async function getCatalogItem(db, { id = null, code = null }) {
  const result = await db.query('SELECT * FROM billing_catalog_items WHERE ($1::uuid IS NOT NULL AND id = $1) OR ($2::text IS NOT NULL AND code = $2)', [id, code]);
  return result.rowCount ? catalogItemFromRow(result.rows[0]) : null;
}

export async function createCatalogItem(client, input) {
  const duplicate = await client.query('SELECT 1 FROM billing_catalog_items WHERE code = $1', [input.code]);
  if (duplicate.rowCount) throw new BillingError(409, 'CATALOG_CODE_TAKEN', 'An item with this code already exists.');
  const id = randomUUID();
  await client.query(
    `INSERT INTO billing_catalog_items (id, kind, code, name, credits, duration_days, prices, active, sort_order)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [id, input.kind, input.code, input.name, input.credits, input.durationDays, JSON.stringify(input.prices), input.active, input.sortOrder],
  );
  return getCatalogItem(client, { id });
}

export async function updateCatalogItem(client, id, input) {
  const current = await client.query('SELECT * FROM billing_catalog_items WHERE id = $1 FOR UPDATE', [id]);
  if (!current.rowCount) throw new BillingError(404, 'CATALOG_ITEM_NOT_FOUND', 'This item does not exist.');
  const merged = { ...catalogItemFromRow(current.rows[0]), ...input };
  const parsed = catalogItemInputSchema.safeParse(merged);
  if (!parsed.success) throw new BillingError(400, 'VALIDATION_ERROR', parsed.error.issues[0]?.message ?? 'Check the item details.');
  const value = parsed.data;
  await client.query(
    `UPDATE billing_catalog_items SET name = $2, credits = $3, duration_days = $4, prices = $5, active = $6, sort_order = $7, updated_at = NOW() WHERE id = $1`,
    [id, value.name, value.credits, value.durationDays, JSON.stringify(value.prices), value.active, value.sortOrder],
  );
  return getCatalogItem(client, { id });
}

export function planMatchesOrganization(plan, businessType) {
  if (plan.audience === 'all') return true;
  if (plan.audience === 'seller') return businessType === 'dmc' || businessType === 'hotelier';
  return plan.audience === businessType;
}

// What the buyer pays, computed only on the server from the stored price (never from the client).
export function quote(billingConfig, netMinor, currency) {
  return priceWithTax(billingConfig, currency, netMinor);
}

export async function billingSwitches(db) {
  const [subscriptions, credits, featuredListings] = await Promise.all([
    getSetting(db, 'monetization_subscriptions_enabled'),
    getSetting(db, 'monetization_credits_enabled'),
    getSetting(db, 'monetization_featured_listings_enabled'),
  ]);
  return { subscriptions, credits, featuredListings, any: subscriptions || credits || featuredListings };
}

// The plan whose limits apply: the organization's trialing/active subscription, else an active plan with the
// code "free" if an admin created one, else none (no limits).
export async function currentEntitlement(db, organizationId) {
  const live = await db.query(
    `SELECT plan.id, plan.code, plan.name, plan.features FROM billing_subscriptions subscription
     JOIN billing_plans plan ON plan.id = subscription.plan_id
     WHERE subscription.organization_id = $1 AND subscription.status IN ('trialing', 'active')
     ORDER BY subscription.created_at DESC LIMIT 1`,
    [organizationId],
  );
  const row = live.rows[0] ?? (await db.query("SELECT id, code, name, features FROM billing_plans WHERE code = 'free' AND active")).rows[0];
  return row ? { planId: row.id, code: row.code, name: row.name, features: { monthlyCredits: 0, maxOffersPerMonth: null, ...row.features } } : null;
}
