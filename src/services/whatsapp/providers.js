import { randomUUID } from 'node:crypto';
import { maskPhone } from './phone.js';

/**
 * WhatsApp provider clients. Each client exposes `send(message)` and resolves with
 * `{ providerMessageId }`, or throws a WhatsAppDeliveryError whose `retryable` flag tells the
 * outbox whether to back off and retry (429, 5xx, network, provider throttling) or give up
 * (validation, authentication, recipient not on WhatsApp, template problems).
 *
 * message = { kind: 'alert' | 'verification', to: '+E164', eventType, label, link, code }
 * Message content never includes guest names or contact details: alerts carry the alert
 * type label and a link to the app only.
 */
export class WhatsAppDeliveryError extends Error {
  constructor(code, { retryable, retryAfterMs = null, status = null } = {}) {
    super('WhatsApp provider request failed.');
    this.name = 'WhatsAppDeliveryError';
    this.code = code;
    this.retryable = Boolean(retryable);
    this.retryAfterMs = retryAfterMs;
    this.status = status;
  }
}

function retryAfterMs(headers, body) {
  const header = headers?.get?.('retry-after');
  const seconds = Number(header ?? body?.retry_after);
  if (Number.isFinite(seconds) && seconds > 0) return Math.min(seconds, 3600) * 1000;
  return null;
}

// Meta Graph API error codes (WhatsApp Cloud API error-codes reference).
// Retry later with backoff: rate limits, throughput, temporary/unknown failures, pair rate limit, maintenance.
const META_RETRYABLE = new Set([4, 80007, 130429, 131000, 131016, 131056, 131057]);
// Credentials or permissions: an operator must fix configuration.
const META_AUTH = new Set([0, 3, 10, 190, 131005]);

export function classifyMetaError(status, body, headers) {
  const code = Number(body?.error?.code);
  const wait = retryAfterMs(headers, body);
  if (Number.isInteger(code)) {
    if (META_RETRYABLE.has(code)) return new WhatsAppDeliveryError(`meta_${code}`, { retryable: true, retryAfterMs: wait, status });
    if (META_AUTH.has(code)) return new WhatsAppDeliveryError('provider_auth_failed', { retryable: false, status });
    if (status >= 500) return new WhatsAppDeliveryError(`meta_${code}`, { retryable: true, retryAfterMs: wait, status });
    return new WhatsAppDeliveryError(`meta_${code}`, { retryable: false, status });
  }
  return classifyHttpStatus(status, wait);
}

function classifyHttpStatus(status, wait) {
  if (status === 429) return new WhatsAppDeliveryError('provider_rate_limited', { retryable: true, retryAfterMs: wait, status });
  if (status === 408 || status >= 500) return new WhatsAppDeliveryError('provider_temporary_failure', { retryable: true, retryAfterMs: wait, status });
  if (status === 401 || status === 403) return new WhatsAppDeliveryError('provider_auth_failed', { retryable: false, status });
  return new WhatsAppDeliveryError('provider_rejected', { retryable: false, status });
}

// WasenderAPI documents an error body of { message, errors? } and a rate-limit body with
// retry_after, but not the HTTP status codes; classification is by status plus those fields.
export function classifyWasenderError(status, body, headers) {
  const wait = retryAfterMs(headers, body);
  if (status === 429 || (wait && status < 500)) return new WhatsAppDeliveryError('provider_rate_limited', { retryable: true, retryAfterMs: wait ?? null, status });
  const message = typeof body?.message === 'string' ? body.message.toLowerCase() : '';
  // "Session is not Connected": the operator must reconnect the WhatsApp session; retry with backoff.
  if (message.includes('not connected')) return new WhatsAppDeliveryError('provider_session_disconnected', { retryable: true, retryAfterMs: wait, status });
  if (message.includes('subscription')) return new WhatsAppDeliveryError('provider_subscription_inactive', { retryable: false, status });
  return classifyHttpStatus(status, wait);
}

async function postJson(fetchImpl, url, { headers, body, timeoutMs }) {
  let response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
    });
  } catch {
    throw new WhatsAppDeliveryError('provider_unavailable', { retryable: true });
  }
  const payload = await response.json().catch(() => null);
  return { response, payload };
}

export function metaMessageBody(settings, message) {
  const { meta } = settings;
  const to = message.to.replace(/^\+/, '');
  if (message.kind === 'verification') {
    // Authentication template with a copy-code button: the code goes in the body and the button.
    const components = [{ type: 'body', parameters: [{ type: 'text', text: message.code }] }];
    if (meta.verificationButton) components.push({ type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: message.code }] });
    return {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to,
      type: 'template',
      template: { name: meta.verificationTemplate, language: { code: meta.templateLanguage }, components },
    };
  }
  const mapped = meta.templateMap[message.eventType];
  const template = mapped ?? { name: meta.alertTemplate, params: ['label', 'link'], language: null };
  const values = { label: message.label, link: message.link };
  const parameters = template.params.map((param) => ({ type: 'text', text: values[param] }));
  return {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: 'template',
    template: {
      name: template.name,
      language: { code: template.language ?? meta.templateLanguage },
      ...(parameters.length ? { components: [{ type: 'body', parameters }] } : {}),
    },
  };
}

export function wasenderMessageText(settings, message) {
  if (message.kind === 'verification') {
    const minutes = Math.round(settings.verification.codeTtlMs / 60000);
    return `${message.code} is your VoyageHub WhatsApp verification code. It expires in ${minutes} minutes. Do not share this code with anyone.`;
  }
  return `VoyageHub alert: ${message.label}.\nOpen VoyageHub to see the details: ${message.link}\n\nReply STOP to turn off WhatsApp alerts.`;
}

function createMetaClient(settings, { fetchImpl }) {
  const { meta, credentials } = settings;
  const url = `${meta.graphBaseUrl}/${meta.graphVersion}/${meta.phoneNumberId}/messages`;
  return {
    name: 'meta',
    async send(message) {
      const { response, payload } = await postJson(fetchImpl, url, {
        headers: { authorization: `Bearer ${credentials.metaToken}` },
        body: metaMessageBody(settings, message),
        timeoutMs: settings.timeoutMs,
      });
      if (!response.ok) throw classifyMetaError(response.status, payload, response.headers);
      const id = payload?.messages?.[0]?.id;
      if (typeof id !== 'string' || !id) throw new WhatsAppDeliveryError('provider_invalid_response', { retryable: false, status: response.status });
      return { providerMessageId: id.slice(0, 160) };
    },
  };
}

function createWasenderClient(settings, { fetchImpl }) {
  const url = `${settings.wasender.apiBaseUrl}/api/send-message`;
  return {
    name: 'wasender',
    async send(message) {
      const { response, payload } = await postJson(fetchImpl, url, {
        headers: { authorization: `Bearer ${settings.credentials.wasenderApiKey}` },
        body: { to: message.to, text: wasenderMessageText(settings, message) },
        timeoutMs: settings.timeoutMs,
      });
      if (!response.ok) throw classifyWasenderError(response.status, payload, response.headers);
      if (payload?.success === false) throw classifyWasenderError(response.status, payload, response.headers);
      const id = payload?.data?.msgId;
      if (id === undefined || id === null || id === '') throw new WhatsAppDeliveryError('provider_invalid_response', { retryable: false, status: response.status });
      return { providerMessageId: String(id).slice(0, 160) };
    },
  };
}

/**
 * Development-only client: prints messages (including verification codes) to the server
 * log so the opt-in flow can be completed locally. Refused when NODE_ENV=production.
 */
function createConsoleClient(settings, { log }) {
  return {
    name: 'console',
    async send(message) {
      if (process.env.NODE_ENV === 'production') throw new WhatsAppDeliveryError('provider_not_configured', { retryable: false });
      log(`\n----- [dev whatsapp] to ${maskPhone(message.to)} -----\n${wasenderMessageText(settings, message)}\n-----------------------`);
      return { providerMessageId: `console-${randomUUID()}` };
    },
  };
}

/** Returns a client for the configured provider, or null when WhatsApp is disabled. */
export function createWhatsAppClient(settings, { fetchImpl = globalThis.fetch, log = console.log } = {}) {
  if (!settings) return null;
  if (settings.provider === 'meta') return createMetaClient(settings, { fetchImpl });
  if (settings.provider === 'wasender') return createWasenderClient(settings, { fetchImpl });
  if (settings.provider === 'console') return createConsoleClient(settings, { log });
  return null;
}

export function alertContent(settings, eventType, labels) {
  return {
    label: labels.get(eventType) ?? 'New activity on your account',
    link: `${settings.appBaseUrl}/workspace`,
  };
}
