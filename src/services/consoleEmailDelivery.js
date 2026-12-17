import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { buildEmailActionMessage } from './emailActionMessage.js';

/**
 * Development-only email delivery. Instead of sending, it prints each message (including
 * verification and password-reset links) to the server log and writes it to
 * LOCAL_MAIL_DIRECTORY so the sign-up and recovery flows can be completed locally.
 * Config loading refuses EMAIL_PROVIDER=console when NODE_ENV=production.
 */
export function createConsoleEmailDelivery({
  pool,
  provider = process.env.EMAIL_PROVIDER,
  appBaseUrl = process.env.APP_BASE_URL ?? 'http://localhost:5180',
  directory = process.env.LOCAL_MAIL_DIRECTORY ?? '.data/mail',
  tokenEncryptionKey,
  log = console.log,
} = {}) {
  if (provider !== 'console' || !tokenEncryptionKey || !pool) return null;
  if (process.env.NODE_ENV === 'production') return null;
  const baseUrl = new URL(appBaseUrl);
  const mailDirectory = resolve(directory);

  return async ({ idempotencyKey, recipientEmail, notification }) => {
    const email = await buildEmailActionMessage({ pool, tokenEncryptionKey, appBaseUrl: baseUrl, recipientEmail, notification });
    const rendered = `To: ${email.to}\nSubject: ${email.subject}\n\n${email.text}\n`;
    log(`\n----- [dev email] -----\n${rendered}-----------------------`);
    await mkdir(mailDirectory, { recursive: true });
    const safeKey = String(idempotencyKey ?? Date.now()).replace(/[^a-z0-9_-]/gi, '_').slice(0, 80);
    await writeFile(resolve(mailDirectory, `${new Date().toISOString().replace(/[:.]/g, '-')}_${safeKey}.txt`), rendered);
  };
}
