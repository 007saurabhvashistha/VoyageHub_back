import { inspectWhatsAppConfig } from './config.js';

/**
 * Operations view of WhatsApp delivery: provider, whether its settings are complete,
 * queue depth and the most recent error. Never includes credentials or phone numbers.
 */
export async function whatsappHealth(pool, { env = process.env } = {}) {
  const inspected = inspectWhatsAppConfig(env);
  const settings = inspected.settings;
  const provider = settings?.provider ?? inspected.provider;
  const credentials = settings?.credentials ?? {};
  const [queue, lastError, lastSent, contacts] = await Promise.all([
    pool.query(
      `SELECT
         COUNT(*) FILTER (WHERE status IN ('pending', 'processing')) AS queued,
         COUNT(*) FILTER (WHERE status = 'retrying') AS retrying,
         COUNT(*) FILTER (WHERE status = 'blocked_config') AS blocked,
         COUNT(*) FILTER (WHERE status = 'dead_letter') AS dead_letter,
         COUNT(*) FILTER (WHERE status IN ('sent', 'delivered', 'read') AND sent_at > NOW() - INTERVAL '24 hours') AS sent_last_day,
         COUNT(*) FILTER (WHERE status = 'failed' AND failed_at > NOW() - INTERVAL '24 hours') AS failed_last_day
       FROM whatsapp_outbox`,
    ),
    pool.query('SELECT provider, last_error_code, last_error_at FROM whatsapp_outbox WHERE last_error_at IS NOT NULL ORDER BY last_error_at DESC LIMIT 1'),
    pool.query("SELECT MAX(sent_at) AS last_sent_at FROM whatsapp_outbox WHERE sent_at IS NOT NULL"),
    pool.query("SELECT COUNT(*) FILTER (WHERE status = 'verified') AS verified, COUNT(*) FILTER (WHERE status = 'opted_out') AS opted_out FROM user_whatsapp_contacts"),
  ]);
  const counts = queue.rows[0];
  const error = lastError.rows[0];
  return {
    provider,
    enabled: Boolean(settings) && provider !== 'disabled',
    configured: Boolean(settings),
    configError: inspected.error,
    official: provider === 'meta',
    statusWebhook: provider === 'meta'
      ? Boolean(credentials.metaAppSecret && credentials.metaWebhookVerifyToken)
      : provider === 'wasender' ? Boolean(credentials.wasenderWebhookSecret) : false,
    queue: {
      queued: Number(counts.queued),
      retrying: Number(counts.retrying),
      blocked: Number(counts.blocked),
      deadLetter: Number(counts.dead_letter),
      sentLast24h: Number(counts.sent_last_day),
      failedLast24h: Number(counts.failed_last_day),
    },
    lastError: error ? { provider: error.provider, code: error.last_error_code, at: error.last_error_at } : null,
    lastSentAt: lastSent.rows[0]?.last_sent_at ?? null,
    contacts: { verified: Number(contacts.rows[0].verified), optedOut: Number(contacts.rows[0].opted_out) },
  };
}
