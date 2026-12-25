import { Router } from 'express';
import { z } from 'zod';
import { config } from '../config/index.js';
import { loadComparisonRates } from '../services/comparisonRates.js';
import { parseWith } from '../utils/validation.js';
import { loadSession, requireActiveAccount, requireCsrf, requireMfaForPlatformAdmin } from './auth.routes.js';

// Currencies a user can pick as their display currency. Rates come from the offer-comparison
// rate source (comparisonRates.js); a currency without a rate falls back to original-only prices.
export const displayCurrencies = Object.freeze(['INR', 'USD', 'EUR', 'GBP', 'AED', 'AUD', 'CAD', 'CHF', 'JPY', 'SGD', 'THB']);
const displayCurrencySet = new Set(displayCurrencies);

const displayPreferencesSchema = z.object({
  display_currency: z.string().trim().toUpperCase().refine((value) => displayCurrencySet.has(value), 'Choose a supported display currency.'),
}).strict();

const ratesQuerySchema = z.object({
  quote: z.string().trim().toUpperCase().refine((value) => displayCurrencySet.has(value), 'Choose a supported display currency.'),
});

function defaultDisplayCurrency() {
  return displayCurrencySet.has(config.defaultCurrency) ? config.defaultCurrency : 'INR';
}

function displayPreferencesDto(row) {
  return { displayCurrency: row?.display_currency ?? defaultDisplayCurrency(), updatedAt: row?.updated_at ?? null };
}

function fail(response, status, code, message) {
  return response.status(status).json({ error: { code, message } });
}

export function createPreferencesRouter({ pool, comparisonRateFetch = globalThis.fetch }) {
  const router = Router();
  router.use((request, response, next) => loadSession(pool, request, response, next));
  router.use(requireMfaForPlatformAdmin);
  router.use((request, response, next) => requireActiveAccount(pool, request, response, next));

  router.get('/display', async (request, response, next) => {
    try {
      const result = await pool.query('SELECT display_currency, updated_at FROM user_display_preferences WHERE user_id = $1', [request.auth.user_id]);
      return response.json({ preferences: displayPreferencesDto(result.rows[0]), supportedCurrencies: displayCurrencies });
    } catch (error) {
      return next(error);
    }
  });

  router.put('/display', requireCsrf, async (request, response, next) => {
    const input = parseWith(displayPreferencesSchema, request.body);
    if (input.error) return fail(response, 400, 'VALIDATION_ERROR', input.error);
    try {
      const result = await pool.query(
        `INSERT INTO user_display_preferences (user_id, display_currency, updated_at) VALUES ($1, $2, NOW())
         ON CONFLICT (user_id) DO UPDATE SET display_currency = EXCLUDED.display_currency, updated_at = NOW()
         RETURNING display_currency, updated_at`,
        [request.auth.user_id, input.data.display_currency],
      );
      return response.json({ preferences: displayPreferencesDto(result.rows[0]), supportedCurrencies: displayCurrencies });
    } catch (error) {
      return next(error);
    }
  });

  // Latest timestamped rates from every supported currency into the requested display currency.
  router.get('/exchange-rates', async (request, response, next) => {
    const input = parseWith(ratesQuerySchema, request.query);
    if (input.error) return fail(response, 400, 'VALIDATION_ERROR', input.error);
    const quoteCurrency = input.data.quote;
    try {
      const rates = await loadComparisonRates(pool, displayCurrencies.filter((currency) => currency !== quoteCurrency), { quoteCurrency, fetchImpl: comparisonRateFetch });
      const available = [...rates.values()].filter(Boolean).map((rate) => ({
        baseCurrency: rate.baseCurrency,
        rate: rate.rate,
        rateDate: rate.rateDate,
        fetchedAt: rate.fetchedAt,
        provider: rate.provider,
        stale: rate.stale,
      }));
      response.set('cache-control', 'private, max-age=300');
      return response.json({ quoteCurrency, rates: available });
    } catch (error) {
      return next(error);
    }
  });

  return router;
}
