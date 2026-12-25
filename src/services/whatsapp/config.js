import { webhookEventTypes } from '../../config/referenceData.js';

export const WHATSAPP_PROVIDERS = ['disabled', 'console', 'wasender', 'meta'];

// Notification types a user may choose to receive on WhatsApp. These are the same
// business events organizations can subscribe to as webhooks; account, security and
// document events are deliberately not offered.
export const whatsappAlertTypes = webhookEventTypes;

export function whatsappAlertTypesFor(businessType) {
  return whatsappAlertTypes.filter((type) => type.businessTypes.includes(businessType));
}

const DEFAULT_RATE_PER_MINUTE = { console: 600, wasender: 10, meta: 600 };

function text(env, name) {
  const value = env[name];
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function positiveInt(env, name, fallback, { min = 1, max = 100000 } = {}) {
  const raw = text(env, name);
  if (raw === null) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) throw invalid(`${name} must be an integer between ${min} and ${max}.`);
  return value;
}

function invalid(message) {
  return Object.assign(new Error(message), { code: 'INVALID_DEPLOYMENT_CONFIG' });
}

function httpsUrl(env, name, fallback) {
  const raw = text(env, name) ?? fallback;
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw invalid(`${name} must be a valid URL.`);
  }
  if (url.protocol !== 'https:' || url.username || url.password) throw invalid(`${name} must be an HTTPS URL without credentials.`);
  return url.origin;
}

function parseTemplateMap(env) {
  const raw = text(env, 'META_WHATSAPP_TEMPLATE_MAP');
  if (!raw) return {};
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw invalid('META_WHATSAPP_TEMPLATE_MAP must be a JSON object of notification type to template.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw invalid('META_WHATSAPP_TEMPLATE_MAP must be a JSON object.');
  const known = new Set(whatsappAlertTypes.map((type) => type.value));
  const map = {};
  for (const [eventType, entry] of Object.entries(parsed)) {
    if (!known.has(eventType)) throw invalid(`META_WHATSAPP_TEMPLATE_MAP has an unknown notification type: ${eventType}.`);
    const template = typeof entry === 'string' ? { name: entry } : entry;
    if (!template || typeof template.name !== 'string' || !/^[a-z0-9_]{1,512}$/.test(template.name)) {
      throw invalid(`META_WHATSAPP_TEMPLATE_MAP.${eventType} must be a template name (lowercase letters, digits, underscores).`);
    }
    const params = template.params ?? ['label', 'link'];
    if (!Array.isArray(params) || params.some((param) => !['label', 'link'].includes(param))) {
      throw invalid(`META_WHATSAPP_TEMPLATE_MAP.${eventType}.params may only list "label" and "link".`);
    }
    if (template.language !== undefined && (typeof template.language !== 'string' || !/^[a-z]{2,3}(_[A-Z]{2})?$/.test(template.language))) {
      throw invalid(`META_WHATSAPP_TEMPLATE_MAP.${eventType}.language must be a template language code such as en or en_US.`);
    }
    map[eventType] = { name: template.name, params, language: template.language ?? null };
  }
  return map;
}

/**
 * Reads WhatsApp settings from the environment. Throws when the selected provider is
 * missing required credentials, or when the dev-only console provider is used in production.
 * Secrets are returned only inside `credentials` and never included in status output.
 */
export function loadWhatsAppConfig(env = process.env) {
  const provider = (text(env, 'WHATSAPP_PROVIDER') ?? 'disabled').toLowerCase();
  if (!WHATSAPP_PROVIDERS.includes(provider)) throw invalid('WHATSAPP_PROVIDER must be disabled, console, wasender or meta.');
  const production = env.NODE_ENV === 'production';
  if (production && provider === 'console') {
    throw invalid('WHATSAPP_PROVIDER=console is for development only; use meta (recommended) or wasender in production.');
  }

  const base = {
    provider,
    appBaseUrl: (text(env, 'APP_BASE_URL') ?? 'http://localhost:5180').replace(/\/+$/, ''),
    maxPerMinute: positiveInt(env, 'WHATSAPP_MAX_PER_MINUTE', DEFAULT_RATE_PER_MINUTE[provider] ?? 60, { max: 60000 }),
    maxAttempts: positiveInt(env, 'WHATSAPP_MAX_ATTEMPTS', 6, { max: 20 }),
    retryBaseMs: positiveInt(env, 'WHATSAPP_RETRY_BASE_SECONDS', 30, { max: 3600 }) * 1000,
    retryMaxMs: positiveInt(env, 'WHATSAPP_RETRY_MAX_MINUTES', 360, { max: 1440 }) * 60000,
    timeoutMs: positiveInt(env, 'WHATSAPP_TIMEOUT_MS', 10000, { min: 1000, max: 60000 }),
    intervalMs: positiveInt(env, 'WHATSAPP_JOB_INTERVAL_SECONDS', 5, { max: 3600 }) * 1000,
    verification: {
      codeTtlMs: positiveInt(env, 'WHATSAPP_CODE_TTL_MINUTES', 10, { max: 60 }) * 60000,
      maxAttempts: positiveInt(env, 'WHATSAPP_CODE_MAX_ATTEMPTS', 5, { max: 10 }),
      maxCodesPerHour: positiveInt(env, 'WHATSAPP_CODES_PER_HOUR', 5, { max: 20 }),
      resendCooldownMs: positiveInt(env, 'WHATSAPP_CODE_RESEND_SECONDS', 60, { max: 3600 }) * 1000,
    },
    wasender: {
      apiBaseUrl: httpsUrl(env, 'WASENDER_API_BASE_URL', 'https://www.wasenderapi.com'),
    },
    meta: {
      graphBaseUrl: httpsUrl(env, 'META_GRAPH_API_BASE_URL', 'https://graph.facebook.com'),
      graphVersion: text(env, 'META_GRAPH_API_VERSION') ?? 'v23.0',
      phoneNumberId: text(env, 'META_WHATSAPP_PHONE_NUMBER_ID'),
      alertTemplate: text(env, 'META_WHATSAPP_ALERT_TEMPLATE') ?? 'voyagehub_alert',
      verificationTemplate: text(env, 'META_WHATSAPP_VERIFICATION_TEMPLATE'),
      verificationButton: (text(env, 'META_WHATSAPP_VERIFICATION_BUTTON') ?? 'true').toLowerCase() !== 'false',
      templateLanguage: text(env, 'META_WHATSAPP_TEMPLATE_LANGUAGE') ?? 'en',
      templateMap: parseTemplateMap(env),
    },
    credentials: {
      wasenderApiKey: text(env, 'WASENDER_API_KEY'),
      wasenderWebhookSecret: text(env, 'WASENDER_WEBHOOK_SECRET'),
      metaToken: text(env, 'META_WHATSAPP_TOKEN'),
      metaAppSecret: text(env, 'META_APP_SECRET'),
      metaWebhookVerifyToken: text(env, 'META_WEBHOOK_VERIFY_TOKEN'),
    },
  };

  if (!/^v\d{1,3}\.\d$/.test(base.meta.graphVersion)) throw invalid('META_GRAPH_API_VERSION must look like v23.0.');
  if (!/^[a-z]{2,3}(_[A-Z]{2})?$/.test(base.meta.templateLanguage)) throw invalid('META_WHATSAPP_TEMPLATE_LANGUAGE must be a template language code such as en or en_US.');
  for (const name of [base.meta.alertTemplate, base.meta.verificationTemplate].filter(Boolean)) {
    if (!/^[a-z0-9_]{1,512}$/.test(name)) throw invalid('Meta template names may use lowercase letters, digits and underscores.');
  }

  const missing = missingSettings(base, { production });
  if (missing.length) throw invalid(`WHATSAPP_PROVIDER=${provider} requires: ${missing.join(', ')}.`);
  return base;
}

function missingSettings(settings, { production }) {
  const { provider, credentials, meta } = settings;
  const missing = [];
  if (provider === 'wasender') {
    if (!credentials.wasenderApiKey) missing.push('WASENDER_API_KEY');
    if (production && !credentials.wasenderWebhookSecret) missing.push('WASENDER_WEBHOOK_SECRET');
  }
  if (provider === 'meta') {
    if (!credentials.metaToken) missing.push('META_WHATSAPP_TOKEN');
    if (!meta.phoneNumberId) missing.push('META_WHATSAPP_PHONE_NUMBER_ID');
    else if (!/^\d{5,32}$/.test(meta.phoneNumberId)) missing.push('META_WHATSAPP_PHONE_NUMBER_ID (digits only)');
    if (!meta.verificationTemplate) missing.push('META_WHATSAPP_VERIFICATION_TEMPLATE');
    if (production && !credentials.metaAppSecret) missing.push('META_APP_SECRET');
    if (production && !credentials.metaWebhookVerifyToken) missing.push('META_WEBHOOK_VERIFY_TOKEN');
  }
  return missing;
}

/** Like loadWhatsAppConfig, but returns the error instead of throwing (for health checks). */
export function inspectWhatsAppConfig(env = process.env) {
  try {
    return { settings: loadWhatsAppConfig(env), error: null };
  } catch (error) {
    const provider = typeof env.WHATSAPP_PROVIDER === 'string' ? env.WHATSAPP_PROVIDER.trim().toLowerCase() : 'disabled';
    return { settings: null, error: error.message, provider: WHATSAPP_PROVIDERS.includes(provider) ? provider : 'invalid' };
  }
}
