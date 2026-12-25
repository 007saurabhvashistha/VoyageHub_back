import { alertContent } from '../services/whatsapp/providers.js';
import { whatsappAlertTypes } from '../services/whatsapp/config.js';
import { maskPhone } from '../services/whatsapp/phone.js';

const alertLabels = new Map(whatsappAlertTypes.map((type) => [type.value, type.label]));

function safeErrorCode(error) {
  return typeof error?.code === 'string' && /^[a-z0-9_-]{1,80}$/i.test(error.code) ? error.code : 'delivery_failed';
}

/**
 * Per-provider token bucket. Bursts are kept small (5 seconds' worth) so providers that
 * throttle per second, such as WasenderAPI's account protection, are not flooded; `pause`
 * honours a provider's Retry-After for every queued message, not just the one that hit it.
 */
export function createSendRateLimiter({ perMinute, now = () => Date.now() }) {
  const capacity = Math.max(1, Math.ceil(perMinute / 12));
  const refillPerMs = perMinute / 60000;
  let tokens = capacity;
  let updatedAt = now();
  let pausedUntil = 0;
  const refill = () => {
    const current = now();
    tokens = Math.min(capacity, tokens + (current - updatedAt) * refillPerMs);
    updatedAt = current;
    return current;
  };
  return {
    available() {
      const current = refill();
      if (current < pausedUntil) return 0;
      return Math.floor(tokens);
    },
    take() {
      const current = refill();
      if (current < pausedUntil || tokens < 1) return false;
      tokens -= 1;
      return true;
    },
    pause(ms) {
      pausedUntil = Math.max(pausedUntil, now() + ms);
    },
    get pausedUntil() {
      return pausedUntil;
    },
  };
}

export async function processWhatsAppOutbox(pool, {
  client = null,
  settings = null,
  limiter = null,
  batchSize = 20,
  now = () => new Date(),
  random = Math.random,
  logger = null,
} = {}) {
  const maxAttempts = settings?.maxAttempts ?? 6;
  const baseDelayMs = settings?.retryBaseMs ?? 30000;
  const maxDelayMs = settings?.retryMaxMs ?? 6 * 3600000;
  const limit = client && limiter ? Math.min(batchSize, limiter.available()) : batchSize;
  const result = { claimed: 0, sent: 0, retrying: 0, deadLetter: 0, suppressed: 0, blockedConfig: 0 };
  if (limit <= 0) return result;

  const connection = await pool.connect();
  let claimed;
  const claimedAt = now();
  try {
    await connection.query('BEGIN');
    const selected = await connection.query(
      `SELECT id, notification_id, recipient_user_id, event_type, attempts
       FROM whatsapp_outbox
       WHERE kind = 'alert' AND ((status IN ('pending', 'retrying') AND available_at <= $1)
         OR (status = 'processing' AND locked_at < $1 - INTERVAL '5 minutes')
         OR ($3 AND status = 'blocked_config' AND last_error_code = 'provider_not_configured'))
       ORDER BY available_at, id
       LIMIT $2 FOR UPDATE SKIP LOCKED`,
      [claimedAt, limit, Boolean(client)],
    );
    claimed = selected.rows;
    if (claimed.length) {
      await connection.query(
        `UPDATE whatsapp_outbox SET status = 'processing', locked_at = $2, updated_at = $2 WHERE id = ANY($1::bigint[])`,
        [claimed.map((row) => row.id), claimedAt],
      );
    }
    await connection.query('COMMIT');
  } catch (error) {
    await connection.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    connection.release();
  }
  result.claimed = claimed.length;

  const finish = (id, status, errorCode, extra = {}) => pool.query(
    `UPDATE whatsapp_outbox SET status = $2::varchar, locked_at = NULL, last_error_code = $3::varchar,
       last_error_at = CASE WHEN $3::varchar IS NULL THEN last_error_at ELSE $4::timestamptz END,
       attempts = COALESCE($5::smallint, attempts), available_at = COALESCE($6::timestamptz, available_at), provider = COALESCE($7::varchar, provider), updated_at = $4::timestamptz
     WHERE id = $1`,
    [id, status, errorCode, now(), extra.attempts ?? null, extra.availableAt ?? null, extra.provider ?? null],
  );

  for (const item of claimed) {
    if (!client) {
      await finish(item.id, 'blocked_config', 'provider_not_configured');
      result.blockedConfig += 1;
      continue;
    }
    // Re-check consent and choices at send time: the user may have opted out or left the organization.
    const recipient = await pool.query(
      `SELECT contact.phone_e164, contact.status AS contact_status, recipient.deletion_requested_at,
         EXISTS (SELECT 1 FROM user_whatsapp_alert_types chosen WHERE chosen.user_id = recipient.id AND chosen.event_type = $3) AS chosen,
         EXISTS (SELECT 1 FROM notifications notification JOIN organization_memberships membership
           ON membership.organization_id = notification.organization_id AND membership.user_id = recipient.id
           WHERE notification.id = $2) AS member
       FROM users recipient LEFT JOIN user_whatsapp_contacts contact ON contact.user_id = recipient.id
       WHERE recipient.id = $1`,
      [item.recipient_user_id, item.notification_id, item.event_type],
    );
    const row = recipient.rows[0];
    const reason = !row ? 'recipient_unavailable'
      : row.contact_status !== 'verified' ? 'recipient_not_opted_in'
        : !row.chosen ? 'user_preference'
          : !row.member ? 'recipient_unavailable'
            : row.deletion_requested_at ? 'recipient_unavailable' : null;
    if (reason) {
      await finish(item.id, 'suppressed', reason);
      result.suppressed += 1;
      continue;
    }
    if (limiter && !limiter.take()) {
      // Out of send budget for now: hand the row back untouched.
      await pool.query("UPDATE whatsapp_outbox SET status = CASE WHEN attempts > 0 THEN 'retrying' ELSE 'pending' END, locked_at = NULL, updated_at = $2 WHERE id = $1", [item.id, now()]);
      continue;
    }
    try {
      const { providerMessageId } = await client.send({
        kind: 'alert',
        to: row.phone_e164,
        eventType: item.event_type,
        ...alertContent(settings, item.event_type, alertLabels),
      });
      const sentAt = now();
      await pool.query(
        `UPDATE whatsapp_outbox SET status = 'sent', attempts = attempts + 1, provider = $2, provider_message_id = $3,
           locked_at = NULL, sent_at = $4, last_error_code = NULL, updated_at = $4 WHERE id = $1`,
        [item.id, client.name, providerMessageId, sentAt],
      );
      result.sent += 1;
    } catch (error) {
      const attempts = Number(item.attempts) + 1;
      const deadLetter = error?.retryable !== true || attempts >= maxAttempts;
      const backoff = Math.min(maxDelayMs, baseDelayMs * (2 ** Math.max(0, attempts - 1)));
      const jittered = Math.floor(backoff * (0.5 + random()));
      const waitMs = Math.max(jittered, Number(error?.retryAfterMs) || 0);
      if (error?.retryAfterMs && limiter) limiter.pause(error.retryAfterMs);
      await finish(item.id, deadLetter ? 'dead_letter' : 'retrying', safeErrorCode(error), {
        attempts,
        availableAt: deadLetter ? null : new Date(now().getTime() + waitMs),
        provider: client.name,
      });
      logger?.warn?.('whatsapp_delivery_failed', {
        outboxId: String(item.id), provider: client.name, errorCode: safeErrorCode(error), retryable: !deadLetter, attempts, recipient: maskPhone(row.phone_e164),
      });
      result[deadLetter ? 'deadLetter' : 'retrying'] += 1;
    }
  }
  return result;
}

export function startWhatsAppOutboxWorker(pool, { client = null, settings = null, logger = console } = {}) {
  let active = false;
  let stopped = false;
  const limiter = client ? createSendRateLimiter({ perMinute: settings.maxPerMinute }) : null;
  const run = async () => {
    if (active || stopped) return;
    active = true;
    try {
      await processWhatsAppOutbox(pool, { client, settings, limiter, logger });
    } catch (error) {
      logger.error('whatsapp_outbox_failed', { error: { message: error?.message ?? String(error) } });
    } finally {
      active = false;
    }
  };
  const timer = setInterval(run, settings?.intervalMs ?? 5000);
  timer.unref?.();
  void run();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
