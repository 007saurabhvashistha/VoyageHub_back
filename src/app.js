import { performance } from 'node:perf_hooks';
import express from 'express';
import cookieParser from 'cookie-parser';
import { createAuthRouter } from './routes/auth.routes.js';
import { createMarketplaceRouter } from './routes/marketplace.routes.js';
import { createAdminRouter } from './routes/admin.routes.js';
import { createNotificationRouter } from './routes/notification.routes.js';
import { createOrganizationRouter } from './routes/organization.routes.js';
import { createReferenceDataRouter } from './routes/referenceData.routes.js';
import { createAccountRouter } from './routes/account.routes.js';
import { createLegalRouter } from './routes/legal.routes.js';
import { createVerificationDocumentsRouter } from './routes/verificationDocuments.routes.js';
import { createBookingRouter } from './routes/booking.routes.js';
import { createWebhookRouter } from './routes/webhook.routes.js';
import { createAttachmentRouter } from './routes/attachment.routes.js';
import { createAlertPreferenceRouter, createHotelPropertyRouter } from './routes/hotelProperties.routes.js';
import { createTrustRouter } from './routes/trust.routes.js';
import { createApiTokenRouter, createPublicApiRouter } from './routes/publicApi.routes.js';
import { createReportsRouter } from './routes/reports.routes.js';
import { createPreferencesRouter } from './routes/preferences.routes.js';
import { createBillingRouter, createBillingWebhookRouter } from './routes/billing.routes.js';
import { billingConfig as defaultBillingConfig } from './services/billing/config.js';
import { createBillingProviders } from './services/billing/providers.js';
import { createWhatsAppRouter, createWhatsAppWebhookRouter } from './routes/whatsapp.routes.js';
import { config } from './config/index.js';
import { accessLog, applyHttpSecurity, isTransientDatabaseError, logRequestFailure, requestId } from './utils/httpSecurity.js';
import { logger as defaultLogger } from './utils/logger.js';
import { configureSlowQueryLog, instrumentDatabase, requestMetrics, requestMetricsSettings } from './utils/requestMetrics.js';
import { responseCompression } from './utils/responseCompression.js';

export function createApp({ pool = null, secureCookies = process.env.NODE_ENV === 'production', cookieName = process.env.SESSION_COOKIE_NAME ?? 'lead_exchange_session', emailDelivery = null, tokenEncryptionKey = null, mfaEncryptionKey = null, storage = null, guestDataEncryptionKey = null, webhookEncryptionKey = null, webhookAllowInsecureUrls = undefined, emailVerificationRequired = undefined, comparisonRateFetch = globalThis.fetch, crmItineraryCreate = undefined, marketplaceReadRateLimit = undefined, allowedOrigins = config.http.allowedOrigins, trustedProxies = config.http.trustedProxies, corsAllowedOrigins = undefined, trustProxyHops = undefined, logger = defaultLogger, logRequests = false, whatsapp = null, billingProviders = null, billingConfig = null, metrics = requestMetricsSettings() } = {}) {
  const app = express();

  app.disable('x-powered-by');
  // Server-Timing (total and database time) and per-request query counts; see docs/runbooks/load-testing.md.
  instrumentDatabase(pool);
  configureSlowQueryLog({ logger });
  app.use(requestMetrics(metrics));
  app.use(requestId());
  if (logRequests) app.use(accessLog(logger, { queryCount: metrics.queryCount }));
  applyHttpSecurity(app, { allowedOrigins: corsAllowedOrigins ?? allowedOrigins, trustedProxies, trustProxyHops });
  // gzip/br for JSON responses over 1 KB; skips streams, sign-in and account responses.
  app.use(responseCompression());
  if (storage?.provider === 'local' && typeof storage.createRouter === 'function') app.use('/v1/local-storage', storage.createRouter());

  // WhatsApp provider webhooks verify signatures over the raw body, so they run before the JSON parser.
  app.use('/v1/integrations/whatsapp', createWhatsAppWebhookRouter({ pool, whatsapp, logger }));
  const resolvedBillingConfig = billingConfig ?? defaultBillingConfig();
  const billing = { pool, config: resolvedBillingConfig, providers: createBillingProviders(resolvedBillingConfig, billingProviders), logger };
  // Payment provider webhooks verify signatures over the raw body, so they are mounted before express.json().
  app.use('/v1/billing/webhooks', createBillingWebhookRouter({ billing }));

  // Large groups' guest lists exceed the default body limit.
  app.use('/v1/bookings', express.json({ limit: '64kb' }));
  app.use(express.json({ limit: '16kb' }));
  app.use(cookieParser());
  app.locals.sessionCookieName = cookieName;

  app.get('/v1/health/live', (_request, response) => {
    response.status(200).json({
      status: 'ok',
      service: 'voyagehub-api',
      uptimeSeconds: Math.round(process.uptime()),
    });
  });

  app.get('/v1/health/ready', async (_request, response) => {
    if (!pool) {
      return response.status(503).json({ status: 'not_ready', checks: { database: 'not_configured' } });
    }
    // A database that answers slower than HEALTH_DB_TIMEOUT_MS counts as unavailable, so the load balancer
    // stops routing here instead of queueing requests behind a stuck pool.
    const timeoutMs = Number(process.env.HEALTH_DB_TIMEOUT_MS ?? 2000) || 2000;
    let timer;
    try {
      const started = performance.now();
      await Promise.race([
        pool.query('SELECT 1'),
        new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error('Database readiness check timed out.')), timeoutMs); }),
      ]);
      const latencyMs = Math.round((performance.now() - started) * 10) / 10;
      return response.status(200).json({ status: 'ready', checks: { database: 'connected' }, latencyMs: { database: latencyMs } });
    } catch {
      return response.status(503).json({ status: 'not_ready', checks: { database: 'unavailable' } });
    } finally {
      clearTimeout(timer);
    }
  });

  app.use('/v1/auth', createAuthRouter({ pool, secureCookies, cookieName, emailDelivery, tokenEncryptionKey, mfaEncryptionKey, emailVerificationRequired }));
  app.use('/v1/marketplace', createMarketplaceRouter({ pool, storage, comparisonRateFetch, crmItineraryCreate, marketplaceReadRateLimit }));
  app.use('/v1/admin', createAdminRouter({ pool, storage, guestDataEncryptionKey, billing }));
  app.use('/v1/notifications', createNotificationRouter({ pool }));
  app.use('/v1/whatsapp', createWhatsAppRouter({ pool, whatsapp, logger }));
  app.use('/v1/organization', createOrganizationRouter({ pool }));
  app.use('/v1/reference-data', createReferenceDataRouter({ pool, cookieName }));
  app.use('/v1/account', createAccountRouter({ pool, cookieName, secureCookies }));
  app.use('/v1/legal', createLegalRouter({ pool }));
  app.use('/v1/verification-documents', createVerificationDocumentsRouter({ pool, storage }));
  app.use('/v1/bookings', createBookingRouter({ pool, storage, guestDataEncryptionKey }));
  app.use('/v1/trust', createTrustRouter({ pool }));
  app.use('/v1/attachments', createAttachmentRouter({ pool, storage }));
  app.use('/v1/hotel-properties', createHotelPropertyRouter({ pool, storage }));
  app.use('/v1/alert-preferences', createAlertPreferenceRouter({ pool }));
  app.use('/v1/webhooks', createWebhookRouter({ pool, encryptionKey: webhookEncryptionKey, allowInsecureUrls: webhookAllowInsecureUrls }));
  app.use('/v1/integrations/api-tokens', createApiTokenRouter({ pool }));
  app.use('/v1/public', createPublicApiRouter({ pool }));
  app.use('/v1/reports', createReportsRouter({ pool }));
  app.use('/v1/preferences', createPreferencesRouter({ pool, comparisonRateFetch }));
  app.use('/v1/billing', createBillingRouter({ billing }));

  app.use((_request, response) => {
    response.status(404).json({
      error: {
        code: 'NOT_FOUND',
        message: 'The requested resource was not found.',
      },
    });
  });

  app.use((error, request, response, _next) => {
    // invalid_text_representation: a malformed value such as a non-UUID path parameter reached Postgres.
    // It is a client input problem, so answer 400 without echoing the database message.
    if (error?.code === '22P02') {
      logRequestFailure(logger, request, error, 400);
      if (response.headersSent) return response.destroy();
      return response.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'One of the identifiers or values in this request is not valid.' } });
    }
    const status = error.type === 'entity.too.large' ? 413
      : error.type === 'entity.parse.failed' ? 400
        : error.type === 'encoding.unsupported' || error.type === 'charset.unsupported' ? 415
          : isTransientDatabaseError(error) ? 503
            : 500;
    logRequestFailure(logger, request, error, status);
    if (response.headersSent) return response.destroy();
    const code = status === 413 ? 'PAYLOAD_TOO_LARGE'
      : status === 400 ? 'INVALID_JSON'
        : status === 415 ? 'UNSUPPORTED_ENCODING'
          : status === 503 ? 'SERVICE_UNAVAILABLE'
            : 'INTERNAL_ERROR';
    if (status === 503) response.set('Retry-After', '5');
    return response.status(status).json({
      error: {
        code,
        message: 'The request could not be completed.',
        ...(status >= 500 ? { requestId: request.id } : {}),
      },
    });
  });

  return app;
}
