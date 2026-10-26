import 'dotenv/config';
import { createDatabase } from './db/connect.js';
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
import { config } from './config/index.js';
import { createResendEmailDelivery } from './services/resendEmailDelivery.js';
import { createSmtpEmailDelivery } from './services/smtpEmailDelivery.js';
import { createStorage } from './services/storage/index.js';
import { createMalwareScanner } from './services/malwareScanner.js';
import { resolveEmailTokenEncryptionKey } from './utils/emailActionTokens.js';
import { validateDeployment } from './config/deployment.js';

process.env.NODE_ENV ??= 'production';
validateDeployment();
const port = config.port;
const database = await createDatabase();
const { pool } = database;
const tokenEncryptionKey = resolveEmailTokenEncryptionKey();
const mfaEncryptionKey = resolveEmailTokenEncryptionKey(process.env.MFA_ENCRYPTION_KEY || null);
const guestDataEncryptionKey = resolveEmailTokenEncryptionKey(process.env.GUEST_DATA_ENCRYPTION_KEY || null);
const webhookEncryptionKey = resolveEmailTokenEncryptionKey(process.env.WEBHOOK_SECRET_ENCRYPTION_KEY || null);
const emailDelivery = process.env.EMAIL_PROVIDER === 'smtp'
  ? createSmtpEmailDelivery({ pool, tokenEncryptionKey })
  : createResendEmailDelivery({ pool, tokenEncryptionKey });
if (process.env.NODE_ENV === 'production' && !emailDelivery) {
  await pool.end();
  throw new Error('Production email delivery configuration is invalid.');
}
const storage = createStorage();
const malwareScanner = createMalwareScanner();
const allowedOrigins = [...new Set([...config.http.allowedOrigins, ...(process.env.APP_BASE_URL ? [new URL(process.env.APP_BASE_URL).origin] : [])])];
const app = createApp({ pool, cookieName: config.cookieName, emailDelivery, tokenEncryptionKey, mfaEncryptionKey, storage, guestDataEncryptionKey, webhookEncryptionKey, allowedOrigins });
const stopOutboxWorker = startNotificationOutboxWorker(pool, { deliver: emailDelivery });
const stopDeadlineWorker = startRequestDeadlineWorker(pool);
const stopReminderWorker = startReminderWorker(pool);
const stopRetentionWorker = startAccountRetentionWorker(pool, { storage });
const stopDocumentScanWorker = startDocumentScanWorker(pool, { storage, scanner: malwareScanner });
const stopDocumentExpiryWorker = startDocumentExpiryWorker(pool);
const stopWebhookWorker = startWebhookDeliveryWorker(pool, { encryptionKey: webhookEncryptionKey });
const stopDigestWorker = startAlertDigestWorker(pool, { intervalMs: config.routing.digestIntervalMs });
const stopDailySummaryWorker = startDailyNotificationSummaryWorker(pool, { intervalMs: config.routing.digestIntervalMs });
const stopHotelRoomHoldWorker = startHotelRoomHoldWorker(pool);

const server = app.listen(port, '0.0.0.0', () => {
  console.info('VoyageHub API started.');
});

async function shutdown() {
  stopOutboxWorker();
  stopDeadlineWorker();
  stopReminderWorker();
  stopRetentionWorker();
  stopDocumentScanWorker();
  stopDocumentExpiryWorker();
  stopWebhookWorker();
  stopDigestWorker();
  stopDailySummaryWorker();
  stopHotelRoomHoldWorker();
  server.close(async () => {
    await database.close();
    process.exit(0);
  });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);