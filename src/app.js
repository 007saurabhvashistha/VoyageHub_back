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
import { accessLog, cors, noStore, requestId, securityHeaders } from './utils/httpSecurity.js';
import { logger as defaultLogger } from './utils/logger.js';

export function createApp({ pool = null, secureCookies = process.env.NODE_ENV === 'production', cookieName = process.env.SESSION_COOKIE_NAME ?? 'lead_exchange_session', emailDelivery = null, tokenEncryptionKey = null, mfaEncryptionKey = null, storage = null, guestDataEncryptionKey = null, webhookEncryptionKey = null, webhookAllowInsecureUrls = undefined, emailVerificationRequired = undefined, comparisonRateFetch = globalThis.fetch, crmItineraryCreate = undefined, corsAllowedOrigins = [], trustProxyHops = 0, logger = defaultLogger, logRequests = false } = {}) {
  const app = express();

  app.disable('x-powered-by');
  if (trustProxyHops > 0) app.set('trust proxy', trustProxyHops);
  app.use(requestId());
  app.use(securityHeaders({ hsts: secureCookies }));
  if (logRequests) app.use(accessLog(logger));
  app.use(cors({ allowedOrigins: corsAllowedOrigins }));
  // Signed local-storage download links are opened directly by the browser; mount before the JSON/no-store stack.
  if (storage?.provider === 'local' && typeof storage.createRouter === 'function') app.use('/v1/local-storage', storage.createRouter());
  app.use(noStore());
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
    try {
      await pool.query('SELECT 1');
      return response.status(200).json({ status: 'ready', checks: { database: 'connected' } });
    } catch {
      return response.status(503).json({ status: 'not_ready', checks: { database: 'unavailable' } });
    }
  });

  app.use('/v1/auth', createAuthRouter({ pool, secureCookies, cookieName, emailDelivery, tokenEncryptionKey, mfaEncryptionKey, emailVerificationRequired }));
  app.use('/v1/marketplace', createMarketplaceRouter({ pool, storage, comparisonRateFetch, crmItineraryCreate }));
  app.use('/v1/admin', createAdminRouter({ pool, storage }));
  app.use('/v1/notifications', createNotificationRouter({ pool }));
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

  app.use((_request, response) => {
    response.status(404).json({
      error: {
        code: 'NOT_FOUND',
        message: 'The requested resource was not found.',
      },
    });
  });

  app.use((error, request, response, _next) => {
    if (response.headersSent) return undefined;
    if (error.type === 'entity.too.large') {
      return response.status(413).json({ error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request body is too large.' } });
    }
    if (error.type === 'entity.parse.failed') {
      return response.status(400).json({ error: { code: 'INVALID_JSON', message: 'The request body is not valid JSON.' } });
    }
    if (error.type === 'encoding.unsupported' || error.type === 'charset.unsupported') {
      return response.status(415).json({ error: { code: 'UNSUPPORTED_ENCODING', message: 'The request body encoding is not supported.' } });
    }
    logger.error('unhandled_request_error', { requestId: request.id, method: request.method, path: request.originalUrl.split('?')[0], error });
    return response.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'The request could not be completed.', requestId: request.id } });
  });

  return app;
}