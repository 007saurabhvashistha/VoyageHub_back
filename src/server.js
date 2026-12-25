import 'dotenv/config';
import { apiPoolOptions, createDatabase } from './db/connect.js';
import { enableReadCache, readCacheTtlFromEnv } from './services/readCache.js';
import { createApp } from './app.js';
import { startNotificationOutboxWorker } from './jobs/notificationOutbox.js';
import { startRequestDeadlineWorker } from './jobs/requestDeadlines.js';
import { startReminderWorker } from './jobs/reminders.js';
import { startAccountRetentionWorker } from './jobs/accountRetention.js';
import { startDocumentExpiryWorker, startDocumentScanWorker } from './jobs/verificationDocuments.js';
import { startWebhookDeliveryWorker } from './jobs/webhookDeliveries.js';
import { startAlertDigestWorker } from './jobs/alertDigests.js';
import { startDailyNotificationSummaryWorker } from './jobs/dailyNotificationSummaries.js';
import { startHotelRoomHoldWorker } from './services/hotelRoomHolds.js';
import { startWhatsAppOutboxWorker } from './jobs/whatsappOutbox.js';
import { loadWhatsAppConfig } from './services/whatsapp/config.js';
import { createWhatsAppClient } from './services/whatsapp/providers.js';
import { config } from './config/index.js';
import { createResendEmailDelivery } from './services/resendEmailDelivery.js';
import { createSmtpEmailDelivery } from './services/smtpEmailDelivery.js';
import { createConsoleEmailDelivery } from './services/consoleEmailDelivery.js';
import { createStorage } from './services/storage/index.js';
import { createMalwareScanner } from './services/malwareScanner.js';
import { resolveEmailTokenEncryptionKey } from './utils/emailActionTokens.js';
import { validateDeployment } from './config/deployment.js';
import { logger } from './utils/logger.js';
import { billingConfig } from './services/billing/config.js';
import { billingStartupProblems } from './services/billing/service.js';

const SHUTDOWN_TIMEOUT_MS = 10000;

process.on('unhandledRejection', (reason) => {
  logger.error('unhandled_rejection', { error: reason instanceof Error ? reason : { message: String(reason) } });
});
process.on('uncaughtException', (error) => {
  logger.error('uncaught_exception', { error });
  process.exit(1);
});

function createEmailDelivery({ pool, tokenEncryptionKey }) {
  if (process.env.EMAIL_PROVIDER === 'smtp') return createSmtpEmailDelivery({ pool, tokenEncryptionKey });
  if (process.env.EMAIL_PROVIDER === 'console') return createConsoleEmailDelivery({ pool, tokenEncryptionKey });
  return createResendEmailDelivery({ pool, tokenEncryptionKey });
}

process.env.NODE_ENV ??= 'production';
validateDeployment();
// Throws on incomplete provider settings, and refuses the dev-only console provider in production.
const whatsappSettings = loadWhatsAppConfig();
const whatsappClient = createWhatsAppClient(whatsappSettings);
const whatsapp = { settings: whatsappSettings, client: whatsappClient };
const port = config.port;
const database = await createDatabase({ poolOptions: apiPoolOptions() });
const { pool } = database;
// Settings, current legal documents and destination pickers are cached per process (READ_CACHE_TTL_MS, 0 = off).
enableReadCache(pool, { ttlMs: readCacheTtlFromEnv() });

const schema = await pool.query("SELECT to_regclass('public.schema_migrations') AS ledger").catch(() => null);
if (!schema?.rows[0]?.ledger) {
  logger.error('database_not_migrated', { hint: 'Run `npm run db:migrate` before starting the API.' });
}
const billingProblems = await billingStartupProblems(pool, billingConfig());
if (billingProblems.length) {
  await database.close();
  throw Object.assign(new Error(`A monetization switch is on but billing is not configured: ${billingProblems.join(' ')}`), { code: 'INVALID_DEPLOYMENT_CONFIG' });
}

const tokenEncryptionKey = resolveEmailTokenEncryptionKey();
const mfaEncryptionKey = resolveEmailTokenEncryptionKey(process.env.MFA_ENCRYPTION_KEY || null);
const guestDataEncryptionKey = resolveEmailTokenEncryptionKey(process.env.GUEST_DATA_ENCRYPTION_KEY || null);
const webhookEncryptionKey = resolveEmailTokenEncryptionKey(process.env.WEBHOOK_SECRET_ENCRYPTION_KEY || null);
const emailDelivery = createEmailDelivery({ pool, tokenEncryptionKey });
if (process.env.NODE_ENV === 'production' && !emailDelivery) {
  await database.close();
  throw new Error('Production email delivery configuration is invalid.');
}
const storage = createStorage();
const malwareScanner = createMalwareScanner();
const allowedOrigins = [...new Set([...config.http.allowedOrigins, ...(process.env.APP_BASE_URL ? [new URL(process.env.APP_BASE_URL).origin] : [])])];
const app = createApp({
  pool,
  cookieName: config.cookieName,
  emailDelivery,
  tokenEncryptionKey,
  mfaEncryptionKey,
  storage,
  guestDataEncryptionKey,
  webhookEncryptionKey,
  allowedOrigins,
  trustedProxies: config.http.trustedProxies,
  corsAllowedOrigins: allowedOrigins,
  trustProxyHops: config.http.trustProxyHops,
  logger,
  logRequests: true,
  whatsapp,
});

const stopWorkers = [
  startNotificationOutboxWorker(pool, { deliver: emailDelivery }),
  startRequestDeadlineWorker(pool),
  startReminderWorker(pool),
  startAccountRetentionWorker(pool, { storage }),
  startDocumentScanWorker(pool, { storage, scanner: malwareScanner }),
  startDocumentExpiryWorker(pool),
  startWebhookDeliveryWorker(pool, { encryptionKey: webhookEncryptionKey }),
  startAlertDigestWorker(pool, { intervalMs: config.routing.digestIntervalMs }),
  startDailyNotificationSummaryWorker(pool, { intervalMs: config.routing.digestIntervalMs }),
  startHotelRoomHoldWorker(pool),
  startWhatsAppOutboxWorker(pool, { client: whatsappClient, settings: whatsappSettings, logger }),
];

const server = app.listen(port, '0.0.0.0', () => {
  logger.info('api_started', {
    port,
    environment: process.env.NODE_ENV ?? 'development',
    databaseMode: database.mode,
    emailDelivery: emailDelivery ? (process.env.EMAIL_PROVIDER ?? 'resend') : 'not configured (emails are recorded as blocked)',
    documentStorage: storage ? storage.provider : 'not configured (uploads disabled)',
    malwareScanning: malwareScanner ? malwareScanner.provider : 'not configured (uploads stay unreadable)',
    guestDataEncryption: guestDataEncryptionKey ? 'configured' : 'not configured (booking confirmation disabled)',
    webhookSigning: webhookEncryptionKey ? 'configured' : 'not configured (webhook endpoints disabled)',
    whatsappAlerts: whatsappClient ? whatsappClient.name : 'disabled',
    corsOrigins: allowedOrigins.length ? allowedOrigins : 'same-origin proxy only',
  });
});
// Keep-alive must outlast the load balancer's idle timeout (60 s on most platforms), and headersTimeout
// must exceed keepAliveTimeout. requestTimeout bounds how long a client may take to send a request.
const httpTimeout = (name, fallback) => {
  const value = Number(process.env[name] ?? fallback);
  return Number.isInteger(value) && value >= 0 ? value : fallback;
};
server.keepAliveTimeout = httpTimeout('HTTP_KEEP_ALIVE_TIMEOUT_MS', 65000);
server.headersTimeout = Math.max(httpTimeout('HTTP_HEADERS_TIMEOUT_MS', 66000), server.keepAliveTimeout + 1000);
server.requestTimeout = httpTimeout('HTTP_REQUEST_TIMEOUT_MS', 120000);
server.on('error', (error) => {
  logger.error('api_listen_failed', { port, error });
  process.exit(1);
});

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info('api_stopping', { signal });
  for (const stop of stopWorkers) stop();
  const forceExit = setTimeout(() => {
    logger.warn('api_forced_exit', { afterMs: SHUTDOWN_TIMEOUT_MS });
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  forceExit.unref();
  server.close(async () => {
    await database.close().catch(() => {});
    process.exit(0);
  });
  server.closeIdleConnections?.();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
