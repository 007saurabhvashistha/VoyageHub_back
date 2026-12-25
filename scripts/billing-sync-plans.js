import 'dotenv/config';
import { createDatabase } from '../src/db/connect.js';
import { billingConfig } from '../src/services/billing/config.js';
import { createBillingProviders } from '../src/services/billing/providers.js';
import { syncProviderPlans } from '../src/services/billing/service.js';

// Creates the Razorpay plan / Stripe price for every active plan price that has none yet (or whose amount
// changed). Safe to run repeatedly: existing provider ids are reused and Stripe calls carry idempotency keys.
// Checkout also creates them on demand; running this before launch surfaces key or account problems early.
const { pool, close } = await createDatabase();
try {
  const settings = billingConfig();
  const results = await syncProviderPlans({ pool, config: settings, providers: createBillingProviders(settings), logger: console });
  if (!results.length) console.log('No active plan prices to sync. Create plans in Admin > Billing first.');
  for (const row of results) console.log(`${row.plan} ${row.currency}: ${row.provider} ${row.providerId} (${row.amountMinor} minor units incl. tax)`);
} catch (error) {
  console.error(`Plan sync failed: ${error?.code ?? ''} ${error?.message ?? 'unknown error'}`.trim());
  process.exitCode = 1;
} finally {
  await close();
}
