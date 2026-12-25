import { Router } from 'express';
import express from 'express';
import { createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { loadSession, requireActiveAccount, requireCsrf, requireMfaForPlatformAdmin } from './auth.routes.js';
import { parseWith } from '../utils/validation.js';
import { createRateLimiter } from '../utils/rateLimit.js';
import { whatsappAlertTypesFor } from '../services/whatsapp/config.js';
import { maskPhone, normalizeWhatsAppNumber } from '../services/whatsapp/phone.js';
import {
  applyWhatsAppEvents, parseMetaEvents, parseWasenderEvents, verifyMetaSignature, verifyMetaSubscription, verifyWasenderSignature,
} from '../services/whatsapp/webhooks.js';

const contactSchema = z.object({
  phone: z.string({ error: 'Enter your WhatsApp number.' }).trim().min(4, 'Enter your WhatsApp number.').max(32, 'Enter a valid WhatsApp number.'),
  consent: z.literal(true, { error: 'Confirm that you agree to receive VoyageHub alerts on WhatsApp.' }),
}).strict();
const verifySchema = z.object({ code: z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit code sent to your WhatsApp.') }).strict();
const alertsSchema = z.object({ event_types: z.array(z.string().max(40)).max(100) }).strict();

function fail(response, status, code, message, extra = {}) {
  return response.status(status).json({ error: { code, message, ...extra } });
}

function hashCode(salt, userId, phone, code) {
  return createHmac('sha256', Buffer.from(salt, 'hex')).update(`${userId}:${phone}:${code}`).digest('hex');
}

function contactDto(row, settings, at = new Date()) {
  if (!row) return null;
  const cooldownMs = settings?.verification.resendCooldownMs ?? 60000;
  const canResendAt = row.last_code_sent_at ? new Date(new Date(row.last_code_sent_at).getTime() + cooldownMs) : null;
  return {
    phone: maskPhone(row.phone_e164),
    status: row.status,
    consentAt: row.consent_at,
    verifiedAt: row.verified_at,
    optedOutAt: row.opted_out_at,
    optOutSource: row.opt_out_source,
    codeExpiresAt: row.status === 'pending' && row.code_hash ? row.code_expires_at : null,
    canResendAt: row.status === 'pending' && canResendAt && canResendAt > at ? canResendAt : null,
  };
}

/**
 * Per-user WhatsApp alert settings: verified number with explicit consent, per-type choices, opt-out.
 * `whatsapp` = { settings, client } from loadWhatsAppConfig/createWhatsAppClient, or null when disabled.
 */
export function createWhatsAppRouter({ pool, whatsapp = null, logger = null }) {
  const router = Router();
  const settings = whatsapp?.settings ?? null;
  const client = whatsapp?.client ?? null;
  router.use((request, response, next) => loadSession(pool, request, response, next));
  router.use(requireMfaForPlatformAdmin);
  router.use((request, response, next) => requireActiveAccount(pool, request, response, next));
  const codeLimiter = createRateLimiter({ windowMs: 3600000, limit: 20 }, 'Too many verification codes requested. Try again later.', {
    keyGenerator: (request) => request.auth.user_id,
  });
  const verifyLimiter = createRateLimiter({ windowMs: 900000, limit: 20 }, 'Too many verification attempts. Try again later.', {
    keyGenerator: (request) => request.auth.user_id,
  });

  async function loadState(userId, businessType) {
    const [contact, chosen] = await Promise.all([
      pool.query('SELECT * FROM user_whatsapp_contacts WHERE user_id = $1', [userId]),
      pool.query('SELECT event_type FROM user_whatsapp_alert_types WHERE user_id = $1', [userId]),
    ]);
    const enabled = new Set(chosen.rows.map((row) => row.event_type));
    return {
      available: Boolean(client),
      provider: client ? client.name : 'disabled',
      contact: contactDto(contact.rows[0], settings),
      alertTypes: whatsappAlertTypesFor(businessType).map((type) => ({ value: type.value, label: type.label, enabled: enabled.has(type.value) })),
    };
  }

  router.get('/', async (request, response, next) => {
    try {
      return response.json(await loadState(request.auth.user_id, request.auth.business_type));
    } catch (error) {
      return next(error);
    }
  });

  // Start (or restart) opt-in: record consent and send a one-time code over WhatsApp.
  router.post('/contact', requireCsrf, codeLimiter, async (request, response, next) => {
    if (!client) return fail(response, 503, 'WHATSAPP_NOT_CONFIGURED', 'WhatsApp alerts are not available yet.');
    const input = parseWith(contactSchema, request.body);
    if (input.error) return fail(response, 400, 'VALIDATION_ERROR', input.error);
    const phone = normalizeWhatsAppNumber(input.data.phone);
    if (!phone) return fail(response, 400, 'VALIDATION_ERROR', 'Enter a valid mobile number with country code, for example +91 98765 43210.');
    const userId = request.auth.user_id;
    const { verification } = settings;
    const code = String(randomInt(0, 1000000)).padStart(6, '0');
    const salt = randomBytes(16).toString('hex');
    const at = new Date();
    // Store the new code in a short transaction, then send it after the row lock is released.
    let saved;
    const connection = await pool.connect();
    try {
      await connection.query('BEGIN');
      const existing = (await connection.query('SELECT * FROM user_whatsapp_contacts WHERE user_id = $1 FOR UPDATE', [userId])).rows[0];
      if (existing?.status === 'verified' && existing.phone_e164 === phone) {
        await connection.query('ROLLBACK');
        return fail(response, 409, 'WHATSAPP_ALREADY_VERIFIED', 'This WhatsApp number is already verified.');
      }
      if (existing?.last_code_sent_at && at - new Date(existing.last_code_sent_at) < verification.resendCooldownMs) {
        await connection.query('ROLLBACK');
        const retryAfterSeconds = Math.ceil((verification.resendCooldownMs - (at - new Date(existing.last_code_sent_at))) / 1000);
        response.set('retry-after', String(retryAfterSeconds));
        return fail(response, 429, 'WHATSAPP_CODE_COOLDOWN', `Wait ${retryAfterSeconds} seconds before requesting another code.`, { retryAfterSeconds });
      }
      const windowActive = existing?.code_window_started_at && at - new Date(existing.code_window_started_at) < 3600000;
      const sentInWindow = windowActive ? Number(existing.codes_sent_in_window) : 0;
      if (sentInWindow >= verification.maxCodesPerHour) {
        await connection.query('ROLLBACK');
        return fail(response, 429, 'WHATSAPP_CODE_LIMIT', 'Too many verification codes requested. Try again in an hour.');
      }
      saved = await connection.query(
        `INSERT INTO user_whatsapp_contacts (user_id, phone_e164, status, consent_at, code_hash, code_salt, code_expires_at, code_attempts,
           code_window_started_at, codes_sent_in_window, last_code_sent_at, created_at, updated_at)
         VALUES ($1, $2, 'pending', $3, $4, $5, $6, 0, $7, $8, $3, $3, $3)
         ON CONFLICT (user_id) DO UPDATE SET phone_e164 = EXCLUDED.phone_e164, status = 'pending', consent_at = EXCLUDED.consent_at,
           verified_at = NULL, opted_out_at = NULL, opt_out_source = NULL, code_hash = EXCLUDED.code_hash, code_salt = EXCLUDED.code_salt,
           code_expires_at = EXCLUDED.code_expires_at, code_attempts = 0, code_window_started_at = EXCLUDED.code_window_started_at,
           codes_sent_in_window = EXCLUDED.codes_sent_in_window, last_code_sent_at = EXCLUDED.last_code_sent_at, updated_at = EXCLUDED.updated_at
         RETURNING *`,
        [userId, phone, at, hashCode(salt, userId, phone, code), salt, new Date(at.getTime() + verification.codeTtlMs),
          windowActive ? existing.code_window_started_at : at, sentInWindow + 1],
      );
      await connection.query('COMMIT');
    } catch (error) {
      await connection.query('ROLLBACK').catch(() => {});
      return next(error);
    } finally {
      connection.release();
    }
    try {
      try {
        const sent = await client.send({ kind: 'verification', to: phone, code });
        await pool.query(
          `INSERT INTO whatsapp_outbox (idempotency_key, kind, recipient_user_id, provider, status, attempts, provider_message_id, sent_at)
           VALUES ($1, 'verification', $2, $3, 'sent', 1, $4, NOW()) ON CONFLICT DO NOTHING`,
          [`verification:${randomUUID()}`, userId, client.name, sent.providerMessageId],
        );
      } catch (error) {
        await pool.query(
          `INSERT INTO whatsapp_outbox (idempotency_key, kind, recipient_user_id, provider, status, attempts, last_error_code, last_error_at)
           VALUES ($1, 'verification', $2, $3, 'dead_letter', 1, $4, NOW())`,
          [`verification:${randomUUID()}`, userId, client.name, typeof error?.code === 'string' ? error.code.slice(0, 80) : 'delivery_failed'],
        ).catch(() => {});
        logger?.warn?.('whatsapp_verification_send_failed', { provider: client.name, errorCode: error?.code ?? 'delivery_failed', recipient: maskPhone(phone) });
        return fail(response, 502, 'WHATSAPP_SEND_FAILED', 'We could not send the code to this WhatsApp number. Check the number and try again shortly.');
      }
      return response.status(201).json({ contact: contactDto(saved.rows[0], settings) });
    } catch (error) {
      return next(error);
    }
  });

  router.post('/verify', requireCsrf, verifyLimiter, async (request, response, next) => {
    const input = parseWith(verifySchema, request.body);
    if (input.error) return fail(response, 400, 'VALIDATION_ERROR', input.error);
    const userId = request.auth.user_id;
    const at = new Date();
    const connection = await pool.connect();
    try {
      await connection.query('BEGIN');
      const contact = (await connection.query('SELECT * FROM user_whatsapp_contacts WHERE user_id = $1 FOR UPDATE', [userId])).rows[0];
      if (!contact || contact.status !== 'pending' || !contact.code_hash) {
        await connection.query('ROLLBACK');
        return fail(response, 409, 'WHATSAPP_NO_PENDING_CODE', 'Request a new verification code first.');
      }
      if (new Date(contact.code_expires_at) <= at) {
        await connection.query('UPDATE user_whatsapp_contacts SET code_hash = NULL, code_salt = NULL, code_expires_at = NULL, updated_at = $2 WHERE user_id = $1', [userId, at]);
        await connection.query('COMMIT');
        return fail(response, 410, 'WHATSAPP_CODE_EXPIRED', 'This code has expired. Request a new one.');
      }
      const expected = Buffer.from(contact.code_hash, 'hex');
      const actual = Buffer.from(hashCode(contact.code_salt, userId, contact.phone_e164, input.data.code), 'hex');
      if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
        const attempts = Number(contact.code_attempts) + 1;
        const exhausted = attempts >= (settings?.verification.maxAttempts ?? 5);
        await connection.query(
          `UPDATE user_whatsapp_contacts SET code_attempts = $2,
             code_hash = CASE WHEN $3 THEN NULL ELSE code_hash END, code_salt = CASE WHEN $3 THEN NULL ELSE code_salt END,
             code_expires_at = CASE WHEN $3 THEN NULL ELSE code_expires_at END, updated_at = $4
           WHERE user_id = $1`,
          [userId, attempts, exhausted, at],
        );
        await connection.query('COMMIT');
        return exhausted
          ? fail(response, 429, 'WHATSAPP_CODE_ATTEMPTS_EXCEEDED', 'Too many incorrect codes. Request a new code.')
          : fail(response, 400, 'WHATSAPP_CODE_INVALID', 'That code is not correct.');
      }
      const verified = await connection.query(
        `UPDATE user_whatsapp_contacts SET status = 'verified', verified_at = $2, code_hash = NULL, code_salt = NULL, code_expires_at = NULL,
           code_attempts = 0, updated_at = $2 WHERE user_id = $1 RETURNING *`,
        [userId, at],
      );
      await connection.query('COMMIT');
      return response.json({ contact: contactDto(verified.rows[0], settings) });
    } catch (error) {
      await connection.query('ROLLBACK').catch(() => {});
      return next(error);
    } finally {
      connection.release();
    }
  });

  // Withdraw consent. Works even when the provider is disabled.
  router.post('/opt-out', requireCsrf, async (request, response, next) => {
    const at = new Date();
    try {
      const result = await pool.query(
        `UPDATE user_whatsapp_contacts SET status = 'opted_out', opted_out_at = $2, opt_out_source = 'user',
           code_hash = NULL, code_salt = NULL, code_expires_at = NULL, updated_at = $2
         WHERE user_id = $1 RETURNING *`,
        [request.auth.user_id, at],
      );
      await pool.query(
        `UPDATE whatsapp_outbox SET status = 'suppressed', locked_at = NULL, last_error_code = 'recipient_opted_out', updated_at = $2
         WHERE recipient_user_id = $1 AND status IN ('pending', 'retrying', 'blocked_config')`,
        [request.auth.user_id, at],
      );
      return response.json({ contact: contactDto(result.rows[0], settings) });
    } catch (error) {
      return next(error);
    }
  });

  router.put('/alerts', requireCsrf, async (request, response, next) => {
    const input = parseWith(alertsSchema, request.body);
    if (input.error) return fail(response, 400, 'VALIDATION_ERROR', input.error);
    const allowed = new Set(whatsappAlertTypesFor(request.auth.business_type).map((type) => type.value));
    const chosen = [...new Set(input.data.event_types)];
    const unknown = chosen.find((type) => !allowed.has(type));
    if (unknown) return fail(response, 400, 'VALIDATION_ERROR', 'Choose alert types from the list.');
    const connection = await pool.connect();
    try {
      await connection.query('BEGIN');
      await connection.query('DELETE FROM user_whatsapp_alert_types WHERE user_id = $1 AND NOT (event_type = ANY($2::text[]))', [request.auth.user_id, chosen]);
      if (chosen.length) {
        await connection.query(
          `INSERT INTO user_whatsapp_alert_types (user_id, event_type) SELECT $1, type FROM unnest($2::text[]) AS type
           ON CONFLICT DO NOTHING`,
          [request.auth.user_id, chosen],
        );
      }
      await connection.query('COMMIT');
    } catch (error) {
      await connection.query('ROLLBACK').catch(() => {});
      return next(error);
    } finally {
      connection.release();
    }
    try {
      return response.json(await loadState(request.auth.user_id, request.auth.business_type));
    } catch (error) {
      return next(error);
    }
  });

  return router;
}

/**
 * Provider delivery-status and inbound-message webhooks. Mounted before the JSON body parser
 * so signatures are checked against the exact raw bytes. Unsigned or wrongly signed requests
 * are rejected; processing is idempotent because providers retry deliveries.
 */
export function createWhatsAppWebhookRouter({ pool, whatsapp = null, logger = null }) {
  const router = Router();
  const settings = whatsapp?.settings ?? null;
  const credentials = settings?.credentials ?? {};
  const raw = express.raw({ type: () => true, limit: '1mb' });
  const limiter = createRateLimiter({ windowMs: 60000, limit: 1200 }, 'Too many webhook requests.');

  const parseBody = (request) => {
    try {
      return JSON.parse(Buffer.isBuffer(request.body) ? request.body.toString('utf8') : '');
    } catch {
      return undefined;
    }
  };

  router.get('/meta/webhook', limiter, (request, response) => {
    if (!credentials.metaWebhookVerifyToken) return fail(response, 404, 'NOT_FOUND', 'The requested resource was not found.');
    const challenge = verifyMetaSubscription(request.query, credentials.metaWebhookVerifyToken);
    if (!challenge) return fail(response, 403, 'WEBHOOK_VERIFICATION_FAILED', 'Webhook verification failed.');
    return response.status(200).type('text/plain').send(challenge);
  });

  router.post('/meta/webhook', limiter, raw, async (request, response, next) => {
    if (!credentials.metaAppSecret) return fail(response, 404, 'NOT_FOUND', 'The requested resource was not found.');
    if (!verifyMetaSignature(request.body, request.get('x-hub-signature-256'), credentials.metaAppSecret)) {
      logger?.warn?.('whatsapp_webhook_rejected', { provider: 'meta', reason: 'invalid_signature' });
      return fail(response, 401, 'WEBHOOK_SIGNATURE_INVALID', 'Webhook signature is missing or invalid.');
    }
    const payload = parseBody(request);
    if (payload === undefined) return fail(response, 400, 'INVALID_JSON', 'The request could not be completed.');
    try {
      const result = await applyWhatsAppEvents(pool, 'meta', parseMetaEvents(payload, { phoneNumberId: settings?.meta.phoneNumberId }));
      return response.json({ received: true, ...result });
    } catch (error) {
      return next(error);
    }
  });

  router.post('/wasender/webhook', limiter, raw, async (request, response, next) => {
    if (!credentials.wasenderWebhookSecret) return fail(response, 404, 'NOT_FOUND', 'The requested resource was not found.');
    if (!verifyWasenderSignature(request.get('x-webhook-signature'), credentials.wasenderWebhookSecret)) {
      logger?.warn?.('whatsapp_webhook_rejected', { provider: 'wasender', reason: 'invalid_signature' });
      return fail(response, 401, 'WEBHOOK_SIGNATURE_INVALID', 'Webhook signature is missing or invalid.');
    }
    const payload = parseBody(request);
    if (payload === undefined) return fail(response, 400, 'INVALID_JSON', 'The request could not be completed.');
    try {
      const result = await applyWhatsAppEvents(pool, 'wasender', parseWasenderEvents(payload));
      return response.json({ received: true, ...result });
    } catch (error) {
      return next(error);
    }
  });

  return router;
}
