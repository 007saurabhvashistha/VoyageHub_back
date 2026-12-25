import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { normalizeWhatsAppNumber } from './phone.js';

function safeEqualText(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string' || !left || !right) return false;
  // Compare fixed-length digests so neither the length nor the content leaks through timing.
  return timingSafeEqual(createHash('sha256').update(left).digest(), createHash('sha256').update(right).digest());
}

/**
 * Meta signs each webhook POST with X-Hub-Signature-256: "sha256=" + HMAC-SHA256(raw body, app secret).
 */
export function verifyMetaSignature(rawBody, header, appSecret) {
  if (!Buffer.isBuffer(rawBody) || !appSecret || typeof header !== 'string') return false;
  const match = /^sha256=([a-f0-9]{64})$/i.exec(header.trim());
  if (!match) return false;
  const expected = createHmac('sha256', appSecret).update(rawBody).digest();
  return timingSafeEqual(expected, Buffer.from(match[1].toLowerCase(), 'hex'));
}

/** Meta's GET subscription check: hub.mode=subscribe and hub.verify_token must match. */
export function verifyMetaSubscription(query, verifyToken) {
  if (query?.['hub.mode'] !== 'subscribe' || typeof query?.['hub.challenge'] !== 'string') return null;
  if (!safeEqualText(query['hub.verify_token'], verifyToken)) return null;
  const challenge = query['hub.challenge'];
  return /^[\w.-]{1,256}$/.test(challenge) ? challenge : null;
}

/**
 * WasenderAPI sends the webhook secret configured in its dashboard in X-Webhook-Signature;
 * its docs verify it by comparing it with the stored secret (no HMAC).
 */
export function verifyWasenderSignature(header, secret) {
  return safeEqualText(header, secret);
}

const STOP_WORDS = /^\s*(stop|stop all|unsubscribe|cancel|end|quit|opt out|optout)\s*[.!]*\s*$/i;

export function isStopMessage(text) {
  return typeof text === 'string' && STOP_WORDS.test(text);
}

const META_STATUSES = new Set(['sent', 'delivered', 'read', 'failed']);

/** Normalizes a Meta webhook payload into status and inbound events. */
export function parseMetaEvents(payload, { phoneNumberId = null } = {}) {
  const events = [];
  if (payload?.object !== 'whatsapp_business_account' || !Array.isArray(payload.entry)) return events;
  for (const entry of payload.entry) {
    for (const change of Array.isArray(entry?.changes) ? entry.changes : []) {
      if (change?.field !== 'messages') continue;
      const value = change.value ?? {};
      // Ignore events for other phone numbers on the same WhatsApp Business Account.
      if (phoneNumberId && value.metadata?.phone_number_id && String(value.metadata.phone_number_id) !== String(phoneNumberId)) continue;
      for (const status of Array.isArray(value.statuses) ? value.statuses : []) {
        const mapped = status?.status === 'played' ? 'read' : status?.status;
        if (typeof status?.id !== 'string' || !META_STATUSES.has(mapped)) continue;
        const errorCode = Number(status.errors?.[0]?.code);
        events.push({ type: 'status', providerMessageId: status.id, status: mapped, errorCode: Number.isInteger(errorCode) ? `meta_${errorCode}` : null });
      }
      for (const message of Array.isArray(value.messages) ? value.messages : []) {
        if (message?.type !== 'text' || typeof message.from !== 'string') continue;
        events.push({ type: 'inbound', phone: normalizeWhatsAppNumber(`+${message.from.replace(/^\+/, '')}`), text: message.text?.body ?? '' });
      }
    }
  }
  return events;
}

// WasenderAPI messages.update status codes: 0 ERROR, 1 PENDING, 2 SENT, 3 DELIVERED, 4 READ, 5 PLAYED.
const WASENDER_STATUSES = { 0: 'failed', 2: 'sent', 3: 'delivered', 4: 'read', 5: 'read' };

/** Normalizes a WasenderAPI webhook payload into status and inbound events. */
export function parseWasenderEvents(payload) {
  const events = [];
  const list = (value) => (Array.isArray(value) ? value : value ? [value] : []);
  if (payload?.event === 'messages.update') {
    for (const item of list(payload.data)) {
      const status = WASENDER_STATUSES[Number(item?.update?.status)];
      const id = item?.key?.id;
      if (!status || (typeof id !== 'string' && typeof id !== 'number')) continue;
      events.push({ type: 'status', providerMessageId: String(id), status, errorCode: status === 'failed' ? 'provider_failed' : null });
    }
  }
  if (payload?.event === 'messages.received') {
    for (const message of list(payload.data?.messages)) {
      if (message?.key?.fromMe) continue;
      const sender = message?.key?.cleanedSenderPn;
      if (typeof sender !== 'string' || !sender) continue;
      events.push({ type: 'inbound', phone: normalizeWhatsAppNumber(`+${sender.replace(/^\+/, '')}`), text: message.messageBody ?? '' });
    }
  }
  return events;
}

const RANK = { sent: 1, delivered: 2, read: 3 };

/**
 * Applies normalized events. Idempotent: statuses only move forward (sent, delivered, read),
 * "failed" only replaces "sent", and repeated STOP messages leave an opted-out number unchanged.
 */
export async function applyWhatsAppEvents(pool, provider, events, { now = () => new Date() } = {}) {
  const result = { statusUpdates: 0, optOuts: 0, ignored: 0 };
  for (const event of events) {
    const at = now();
    if (event.type === 'status') {
      let update;
      if (event.status === 'failed') {
        update = await pool.query(
          `UPDATE whatsapp_outbox SET status = 'failed', failed_at = $3, last_error_code = $4, last_error_at = $3, updated_at = $3
           WHERE provider = $1 AND provider_message_id = $2 AND status = 'sent'`,
          [provider, event.providerMessageId, at, event.errorCode ?? 'provider_failed'],
        );
      } else {
        update = await pool.query(
          `UPDATE whatsapp_outbox SET status = $3::varchar,
             delivered_at = CASE WHEN $3::varchar IN ('delivered', 'read') THEN COALESCE(delivered_at, $4::timestamptz) ELSE delivered_at END,
             read_at = CASE WHEN $3::varchar = 'read' THEN COALESCE(read_at, $4::timestamptz) ELSE read_at END,
             updated_at = $4::timestamptz
           WHERE provider = $1 AND provider_message_id = $2
             AND (CASE status WHEN 'sent' THEN 1 WHEN 'delivered' THEN 2 WHEN 'read' THEN 3 WHEN 'failed' THEN 0 ELSE 99 END) < $5::int`,
          [provider, event.providerMessageId, event.status, at, RANK[event.status]],
        );
      }
      if (update.rowCount) result.statusUpdates += update.rowCount;
      else result.ignored += 1;
      continue;
    }
    if (event.type === 'inbound' && event.phone && isStopMessage(event.text)) {
      const optedOut = await pool.query(
        `UPDATE user_whatsapp_contacts SET status = 'opted_out', opted_out_at = $2, opt_out_source = 'inbound_stop',
           code_hash = NULL, code_salt = NULL, code_expires_at = NULL, updated_at = $2
         WHERE phone_e164 = $1 AND status <> 'opted_out' RETURNING user_id`,
        [event.phone, at],
      );
      if (optedOut.rowCount) {
        await pool.query(
          `UPDATE whatsapp_outbox SET status = 'suppressed', locked_at = NULL, last_error_code = 'recipient_opted_out', updated_at = $2
           WHERE recipient_user_id = ANY($1::uuid[]) AND status IN ('pending', 'retrying')`,
          [optedOut.rows.map((row) => row.user_id), at],
        );
      }
      result.optOuts += optedOut.rowCount;
      continue;
    }
    result.ignored += 1;
  }
  return result;
}
