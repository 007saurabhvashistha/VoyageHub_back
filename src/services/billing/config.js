import { z } from 'zod';

// Billing settings come from the environment. They are parsed here (not in src/config/index.js) so the
// API starts without any payment keys while the monetization switches are off.
const optional = (max) => z.string().trim().min(1).max(max).optional();
const providerEnum = z.enum(['razorpay', 'stripe']);

const billingEnvSchema = z.object({
  // Provider for INR charges and for every other currency. An organization can be pinned to one by an admin.
  PAYMENTS_PROVIDER_INR: providerEnum.default('razorpay'),
  PAYMENTS_PROVIDER: providerEnum.default('stripe'),
  RAZORPAY_KEY_ID: optional(64),
  RAZORPAY_KEY_SECRET: optional(128),
  RAZORPAY_WEBHOOK_SECRET: optional(256),
  STRIPE_SECRET_KEY: optional(256),
  STRIPE_WEBHOOK_SECRET: optional(256),
  STRIPE_PUBLISHABLE_KEY: optional(256),
  // Pinned so a Stripe dashboard upgrade never changes object shapes under the code. Matches stripe@23.4.0.
  STRIPE_API_VERSION: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}(\.[a-z]+)?$/).default('2026-12-16.endive'),
  STRIPE_WEBHOOK_TOLERANCE_SECONDS: z.coerce.number().int().min(30).max(900).default(300),
  BILLING_APP_URL: z.url().optional(),
  BILLING_GST_RATE_BPS: z.coerce.number().int().min(0).max(5000).default(1800),
  BILLING_INVOICE_PREFIX: z.string().trim().regex(/^[A-Z]{1,3}$/, 'BILLING_INVOICE_PREFIX must be 1-3 capital letters').default('VH'),
  BILLING_SELLER_NAME: optional(200),
  BILLING_SELLER_ADDRESS: optional(500),
  BILLING_SELLER_GSTIN: z.string().trim().regex(/^[0-9]{2}[A-Z0-9]{13}$/, 'BILLING_SELLER_GSTIN must be a 15-character GSTIN').optional(),
  BILLING_SELLER_STATE_CODE: z.string().trim().regex(/^[0-9]{2}$/, 'BILLING_SELLER_STATE_CODE must be the 2-digit GST state code').optional(),
  BILLING_SELLER_PAN: z.string().trim().regex(/^[A-Z]{5}[0-9]{4}[A-Z]$/).optional(),
  BILLING_SELLER_EMAIL: z.email().optional(),
  BILLING_SAC_CODE: z.string().trim().regex(/^[0-9]{4,8}$/).default('998439'),
});

export function loadBillingConfig(env = process.env) {
  const parsed = billingEnvSchema.safeParse(env);
  if (!parsed.success) {
    const fields = [...new Set(parsed.error.issues.map((issue) => issue.path.join('.')))];
    throw Object.assign(new Error(`Invalid billing settings: ${fields.join(', ')}.`), { code: 'INVALID_DEPLOYMENT_CONFIG' });
  }
  const value = parsed.data;
  const appUrl = (value.BILLING_APP_URL ?? env.APP_BASE_URL ?? 'http://localhost:5173').replace(/\/+$/, '');
  return {
    production: env.NODE_ENV === 'production',
    providerForInr: value.PAYMENTS_PROVIDER_INR,
    providerDefault: value.PAYMENTS_PROVIDER,
    razorpay: value.RAZORPAY_KEY_ID && value.RAZORPAY_KEY_SECRET
      ? { keyId: value.RAZORPAY_KEY_ID, keySecret: value.RAZORPAY_KEY_SECRET, webhookSecret: value.RAZORPAY_WEBHOOK_SECRET ?? null }
      : null,
    stripe: value.STRIPE_SECRET_KEY
      ? { secretKey: value.STRIPE_SECRET_KEY, webhookSecret: value.STRIPE_WEBHOOK_SECRET ?? null, publishableKey: value.STRIPE_PUBLISHABLE_KEY ?? null, apiVersion: value.STRIPE_API_VERSION, toleranceSeconds: value.STRIPE_WEBHOOK_TOLERANCE_SECONDS }
      : null,
    appUrl,
    gstRateBps: value.BILLING_GST_RATE_BPS,
    invoicePrefix: value.BILLING_INVOICE_PREFIX,
    sacCode: value.BILLING_SAC_CODE,
    seller: {
      name: value.BILLING_SELLER_NAME ?? env.LEGAL_ENTITY_NAME ?? null,
      address: value.BILLING_SELLER_ADDRESS ?? null,
      gstin: value.BILLING_SELLER_GSTIN ?? null,
      stateCode: value.BILLING_SELLER_STATE_CODE ?? value.BILLING_SELLER_GSTIN?.slice(0, 2) ?? null,
      pan: value.BILLING_SELLER_PAN ?? null,
      email: value.BILLING_SELLER_EMAIL ?? null,
    },
  };
}

// Without a provider the matching checkout is unavailable; this never exposes which secret is missing to users.
export function providerReady(billingConfig, provider) {
  const settings = billingConfig[provider];
  return Boolean(settings && settings.webhookSecret);
}

export function chooseProvider(billingConfig, currency, preferred = null) {
  if (preferred) return preferred;
  return currency === 'INR' ? billingConfig.providerForInr : billingConfig.providerDefault;
}

// Lists what blocks charging. Production refuses to turn a monetization switch on (and refuses to start with
// one on) until this list is empty; in development the same gaps only disable checkout.
export function billingReadinessProblems(billingConfig) {
  const problems = [];
  const providers = new Set([billingConfig.providerForInr, billingConfig.providerDefault]);
  if (providers.has('razorpay')) {
    if (!billingConfig.razorpay) problems.push('RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET are required.');
    else if (!billingConfig.razorpay.webhookSecret) problems.push('RAZORPAY_WEBHOOK_SECRET is required.');
  }
  if (providers.has('stripe')) {
    if (!billingConfig.stripe) problems.push('STRIPE_SECRET_KEY is required.');
    else if (!billingConfig.stripe.webhookSecret) problems.push('STRIPE_WEBHOOK_SECRET is required.');
  }
  if (!billingConfig.seller.name || !billingConfig.seller.address) problems.push('BILLING_SELLER_NAME (or LEGAL_ENTITY_NAME) and BILLING_SELLER_ADDRESS are required for invoices.');
  if (billingConfig.seller.gstin && !billingConfig.seller.stateCode) problems.push('BILLING_SELLER_STATE_CODE is required.');
  if (billingConfig.production && !billingConfig.appUrl.startsWith('https://')) problems.push('BILLING_APP_URL (or APP_BASE_URL) must be an HTTPS URL.');
  return problems;
}

let cached = null;
export function billingConfig() {
  cached ??= loadBillingConfig();
  return cached;
}
