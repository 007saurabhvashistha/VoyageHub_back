import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { createResendEmailDelivery } from '../src/services/resendEmailDelivery.js';
import { createSmtpEmailDelivery } from '../src/services/smtpEmailDelivery.js';

test('ordinary email sends only a recipient, generic subject and public workspace link', async () => {
  const privateText = randomUUID();
  const notification = { title: privateText, message: privateText, data: { privateText } };
  const pool = { query() { throw new Error('Ordinary email must not read private database records.'); } };
  const shared = { pool, tokenEncryptionKey: randomBytes(32), from: 'notifications@example.test', appBaseUrl: 'https://app.example.test' };
  let smtpMessage;
  const smtp = createSmtpEmailDelivery({
    ...shared, provider: 'smtp', host: 'smtp.example.test', user: randomUUID(), pass: randomUUID(),
    transportFactory: () => ({ async sendMail(message) { smtpMessage = message; } }),
  });
  await smtp({ recipientEmail: 'recipient@example.test', notification });
  assert.deepEqual(Object.keys(smtpMessage).sort(), ['from', 'subject', 'text', 'to']);
  assert.equal(smtpMessage.subject, 'VoyageHub notification');
  assert.equal(JSON.stringify(smtpMessage).includes(privateText), false);
  let providerBody;
  const resend = createResendEmailDelivery({
    ...shared, provider: 'resend', apiKey: randomUUID(),
    fetchImpl: async (_url, options) => { providerBody = JSON.parse(options.body); return { ok: true }; },
  });
  await resend({ idempotencyKey: randomUUID(), recipientEmail: 'recipient@example.test', notification });
  assert.deepEqual(Object.keys(providerBody).sort(), ['from', 'subject', 'text', 'to']);
  assert.equal(providerBody.text, smtpMessage.text);
  assert.equal(JSON.stringify(providerBody).includes(privateText), false);
});