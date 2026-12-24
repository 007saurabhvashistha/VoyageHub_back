import { z } from 'zod';
import { resolveEmailTokenEncryptionKey } from '../utils/emailActionTokens.js';

const publicOrigin = z.url().refine((value) => {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash && url.pathname === '/';
  } catch {
    return false;
  }
});
const encryptionKey = z.string().refine((value) => {
  const key = resolveEmailTokenEncryptionKey(value);
  return Boolean(key && key.toString('base64') === value);
});
const requiredText = z.string().trim().min(1);
const productionSchema = z.object({
  DATABASE_URL: requiredText,
  APP_BASE_URL: publicOrigin,
  EMAIL_PROVIDER: z.enum(['smtp', 'resend']),
  NOTIFICATION_EMAIL_FROM: requiredText,
  EMAIL_TOKEN_ENCRYPTION_KEY: encryptionKey,
  MFA_ENCRYPTION_KEY: encryptionKey,
  GUEST_DATA_ENCRYPTION_KEY: encryptionKey,
  WEBHOOK_SECRET_ENCRYPTION_KEY: encryptionKey,
  EMAIL_VERIFICATION_REQUIRED: z.stringbool().default(true).refine(Boolean),
  WEBHOOK_ALLOW_INSECURE_URLS: z.stringbool().default(false).refine((value) => !value),
  SMTP_HOST: requiredText.optional(),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(587),
  SMTP_SECURE: z.stringbool().optional(),
  SMTP_USER: requiredText.optional(),
  SMTP_PASS: requiredText.optional(),
  RESEND_API_KEY: requiredText.optional(),
}).superRefine((env, context) => {
  const requireField = (name) => {
    if (!env[name]) context.addIssue({ code: 'custom', path: [name], message: 'Required for the selected email provider.' });
  };
  if (env.EMAIL_PROVIDER === 'smtp') {
    for (const name of ['SMTP_HOST', 'SMTP_USER', 'SMTP_PASS']) requireField(name);
  } else {
    requireField('RESEND_API_KEY');
  }
  const keys = ['EMAIL_TOKEN_ENCRYPTION_KEY', 'MFA_ENCRYPTION_KEY', 'GUEST_DATA_ENCRYPTION_KEY', 'WEBHOOK_SECRET_ENCRYPTION_KEY'];
  if (new Set(keys.map((name) => Buffer.from(env[name], 'base64').toString('hex'))).size !== keys.length) {
    context.addIssue({ code: 'custom', path: ['encryptionKeys'], message: 'Use distinct encryption keys.' });
  }
});

export function databaseConnectionOptions(connectionString, { production = false } = {}) {
  if (!production) return { connectionString };
  let url;
  try {
    url = new URL(connectionString);
  } catch {
    throw new Error('DATABASE_URL must be a valid authenticated PostgreSQL URL.');
  }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname || !url.username || !url.password || url.pathname.length < 2) {
    throw new Error('DATABASE_URL must include the PostgreSQL host, database and non-default credentials.');
  }
  const password = decodeURIComponent(url.password).toLowerCase();
  if (['postgres', 'password', 'changeme', 'secret', 'admin', 'replace-with-password'].includes(password)) {
    throw new Error('DATABASE_URL must not use a default or placeholder password.');
  }
  const mode = url.searchParams.get('sslmode');
  if (mode && !['require', 'verify-ca', 'verify-full'].includes(mode)) {
    throw new Error('DATABASE_URL must require certificate-verified TLS in production.');
  }
  if (url.searchParams.has('ssl') && url.searchParams.get('ssl') !== 'true') {
    throw new Error('DATABASE_URL must not disable TLS in production.');
  }
  if (['host', 'port', 'user', 'password', 'database'].some((name) => url.searchParams.has(name))) {
    throw new Error('DATABASE_URL must not override host, database or authentication through query parameters.');
  }
  for (const key of ['sslmode', 'ssl', 'sslcert', 'sslkey', 'sslrootcert']) url.searchParams.delete(key);
  return { connectionString: url.href, ssl: { rejectUnauthorized: true } };
}

export function validateDeployment(env = process.env) {
  const mode = env.NODE_ENV ?? 'production';
  if (!['production', 'development', 'test'].includes(mode)) {
    throw Object.assign(new Error('NODE_ENV must be production, development or test.'), { code: 'INVALID_DEPLOYMENT_CONFIG' });
  }
  if (mode !== 'production') return;
  const result = productionSchema.safeParse(env);
  if (!result.success) {
    const fields = [...new Set(result.error.issues.map((issue) => issue.path.join('.') || 'environment'))];
    throw Object.assign(new Error(`Invalid production configuration. Set valid values for: ${fields.join(', ')}.`), { code: 'INVALID_DEPLOYMENT_CONFIG' });
  }
  try {
    databaseConnectionOptions(result.data.DATABASE_URL, { production: true });
    if (env.STORAGE_PROVIDER && !env.MALWARE_SCANNER) throw new Error('MALWARE_SCANNER is required when production document storage is enabled.');
    if (env.DEBUG?.trim() || /--inspect(?:-brk)?(?:=|\s|$)/.test(env.NODE_OPTIONS ?? '')) throw new Error('Debug logging and inspector options must be disabled in production.');
    if (env.NODE_TLS_REJECT_UNAUTHORIZED === '0') throw new Error('TLS certificate verification must not be disabled in production.');
    for (const origin of (env.CORS_ALLOWED_ORIGINS ?? '').split(',').map((value) => value.trim()).filter(Boolean)) {
      if (!publicOrigin.safeParse(origin).success) throw new Error('CORS_ALLOWED_ORIGINS must contain explicit HTTPS frontend origins.');
    }
  } catch (error) {
    throw Object.assign(error, { code: 'INVALID_DEPLOYMENT_CONFIG' });
  }
}