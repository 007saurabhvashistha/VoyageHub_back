// Thin adapters over the official SDKs (razorpay@2.9.9, stripe@23.4.0). Business logic never calls an SDK
// directly, so tests replace these adapters with fakes and never reach a real API.

export async function createRazorpayAdapter(settings) {
  const { default: Razorpay } = await import('razorpay');
  const client = new Razorpay({ key_id: settings.keyId, key_secret: settings.keySecret });
  // The SDK's axios client has no timeout by default; match the Stripe adapter's 20 s.
  if (client.api?.rq?.defaults) client.api.rq.defaults.timeout = 20000;
  return {
    name: 'razorpay',
    keyId: settings.keyId,
    keySecret: settings.keySecret,
    webhookSecret: settings.webhookSecret,
    createOrder: ({ amount, currency, receipt, notes }) => client.orders.create({ amount, currency, receipt, notes }),
    fetchPayment: (paymentId) => client.payments.fetch(paymentId),
    capturePayment: (paymentId, amount, currency) => client.payments.capture(paymentId, amount, currency),
    createPlan: ({ period, interval, name, amount, currency, notes }) => client.plans.create({ period, interval, item: { name, amount, currency }, notes }),
    createSubscription: ({ planId, totalCount, notes }) => client.subscriptions.create({ plan_id: planId, total_count: totalCount, quantity: 1, customer_notify: true, notes }),
    fetchSubscription: (subscriptionId) => client.subscriptions.fetch(subscriptionId),
    cancelSubscription: (subscriptionId, atCycleEnd) => client.subscriptions.cancel(subscriptionId, atCycleEnd),
    changeSubscriptionPlan: (subscriptionId, planId) => client.subscriptions.update(subscriptionId, { plan_id: planId, schedule_change_at: 'cycle_end' }),
    resumeSubscription: (subscriptionId) => client.subscriptions.resume(subscriptionId, { resume_at: 'now' }),
    refund: (paymentId, { amount, notes, receipt }) => client.payments.refund(paymentId, { amount, speed: 'normal', notes, receipt }),
  };
}

export async function createStripeAdapter(settings) {
  const { default: Stripe } = await import('stripe');
  const client = new Stripe(settings.secretKey, { apiVersion: settings.apiVersion, maxNetworkRetries: 2, timeout: 20000 });
  return {
    name: 'stripe',
    publishableKey: settings.publishableKey,
    webhookSecret: settings.webhookSecret,
    toleranceSeconds: settings.toleranceSeconds,
    createCustomer: (params, idempotencyKey) => client.customers.create(params, { idempotencyKey }),
    createPrice: (params, idempotencyKey) => client.prices.create(params, { idempotencyKey }),
    createCheckoutSession: (params, idempotencyKey) => client.checkout.sessions.create(params, { idempotencyKey }),
    retrieveCheckoutSession: (sessionId) => client.checkout.sessions.retrieve(sessionId),
    retrieveSubscription: (subscriptionId) => client.subscriptions.retrieve(subscriptionId),
    updateSubscription: (subscriptionId, params, idempotencyKey) => client.subscriptions.update(subscriptionId, params, { idempotencyKey }),
    cancelSubscription: (subscriptionId) => client.subscriptions.cancel(subscriptionId),
    retrieveInvoice: (invoiceId) => client.invoices.retrieve(invoiceId, { expand: ['payments'] }),
    createPortalSession: (params) => client.billingPortal.sessions.create(params),
    createRefund: (params, idempotencyKey) => client.refunds.create(params, { idempotencyKey }),
  };
}

// Builds adapters only for providers whose keys are set. `overrides` (tests) replace them entirely.
export function createBillingProviders(billingConfig, overrides = null) {
  if (overrides) return { get: async (name) => overrides[name] ?? null };
  const cache = new Map();
  return {
    async get(name) {
      const settings = billingConfig[name];
      if (!settings) return null;
      if (!cache.has(name)) {
        const created = (name === 'razorpay' ? createRazorpayAdapter(settings) : createStripeAdapter(settings))
          .catch((error) => { cache.delete(name); throw error; });
        cache.set(name, created);
      }
      return cache.get(name);
    },
  };
}
