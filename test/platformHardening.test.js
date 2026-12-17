import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config/index.js';
import { createDevelopmentMalwareScanner } from '../src/services/malwareScanner.js';
import { createLocalStorage } from '../src/services/storage/localStorage.js';
import { createConsoleEmailDelivery } from '../src/services/consoleEmailDelivery.js';
import { createLogger } from '../src/utils/logger.js';

async function listen(app, context) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  context.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

const silentLogger = createLogger({ level: 'silent' });

test('API responses carry security headers, no-store caching and a request id', async (context) => {
  const baseUrl = await listen(createApp({ logger: silentLogger }), context);
  const response = await fetch(`${baseUrl}/v1/health/live`, { headers: { 'x-request-id': 'client-supplied-id-123' } });
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('x-frame-options'), 'DENY');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.match(response.headers.get('content-security-policy'), /default-src 'none'/);
  assert.equal(response.headers.get('x-request-id'), 'client-supplied-id-123');

  const malformedId = await fetch(`${baseUrl}/v1/health/live`, { headers: { 'x-request-id': 'bad id\twith spaces' } });
  assert.notEqual(malformedId.headers.get('x-request-id'), 'bad id\twith spaces');
});

test('malformed JSON bodies are rejected with 400 instead of a server error', async (context) => {
  const baseUrl = await listen(createApp({ logger: silentLogger }), context);
  const response = await fetch(`${baseUrl}/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"email":' });
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error.code, 'INVALID_JSON');
});

test('CORS is granted only to configured origins', async (context) => {
  const baseUrl = await listen(createApp({ logger: silentLogger, corsAllowedOrigins: ['https://app.example.com'] }), context);
  const allowed = await fetch(`${baseUrl}/v1/health/live`, { headers: { origin: 'https://app.example.com' } });
  assert.equal(allowed.headers.get('access-control-allow-origin'), 'https://app.example.com');
  assert.equal(allowed.headers.get('access-control-allow-credentials'), 'true');

  const preflight = await fetch(`${baseUrl}/v1/auth/login`, { method: 'OPTIONS', headers: { origin: 'https://app.example.com', 'access-control-request-method': 'POST' } });
  assert.equal(preflight.status, 204);

  const other = await fetch(`${baseUrl}/v1/health/live`, { headers: { origin: 'https://evil.example.com' } });
  assert.equal(other.headers.get('access-control-allow-origin'), null);
  const otherPreflight = await fetch(`${baseUrl}/v1/auth/login`, { method: 'OPTIONS', headers: { origin: 'https://evil.example.com' } });
  assert.equal(otherPreflight.status, 403);
});

test('unexpected errors return a request id and are logged without leaking details', async (context) => {
  const lines = [];
  const logger = createLogger({ level: 'error', write: (line) => lines.push(JSON.parse(line)) });
  const failingPool = { query: async () => { throw new Error('database exploded'); }, connect: async () => { throw new Error('database exploded'); } };
  const baseUrl = await listen(createApp({ pool: failingPool, logger }), context);
  const response = await fetch(`${baseUrl}/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'someone@example.com', password: 'password123', business_type: 'agency' }),
  });
  assert.equal(response.status, 500);
  const body = await response.json();
  assert.equal(body.error.code, 'INTERNAL_ERROR');
  assert.doesNotMatch(JSON.stringify(body), /exploded/);
  assert.equal(body.error.requestId, response.headers.get('x-request-id'));
  assert.equal(lines.length, 1);
  assert.equal(lines[0].requestId, body.error.requestId);
});

test('the logger redacts credentials and personal data', () => {
  const lines = [];
  const logger = createLogger({ write: (line) => lines.push(JSON.parse(line)) });
  logger.info('event', { recipientEmail: 'a@example.com', password: 'x', nested: { apiKey: 'k', sessionToken: 't' }, emailDelivery: 'smtp' });
  assert.equal(lines[0].recipientEmail, '[redacted]');
  assert.equal(lines[0].password, '[redacted]');
  assert.equal(lines[0].nested.apiKey, '[redacted]');
  assert.equal(lines[0].nested.sessionToken, '[redacted]');
  assert.equal(lines[0].emailDelivery, 'smtp');
});

test('local storage stores objects privately and serves only valid, unexpired signed links', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'voyagehub-storage-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  // Links are signed for a public base URL; the test rewrites them onto the ephemeral server port.
  const storage = { ...createLocalStorage({ directory, publicUrl: 'http://localhost:4000' }), keyPrefix: 'verification-documents' };
  const baseUrl = await listen(createApp({ storage, logger: silentLogger }), context);
  const local = (signedUrl) => { const url = new URL(signedUrl); return `${baseUrl}${url.pathname}${url.search}`; };

  const key = 'verification-documents/org-1/doc-1.pdf';
  await storage.putObject({ key, body: Buffer.from('%PDF-1.4 demo'), contentType: 'application/pdf' });
  assert.equal((await storage.getObject(key)).toString(), '%PDF-1.4 demo');
  await assert.rejects(() => storage.putObject({ key: '../escape.txt', body: Buffer.from('x') }), /Invalid storage key/);
  await assert.rejects(() => storage.getObject('verification-documents/../../etc/passwd'), /Invalid storage key/);

  const options = { expiresInSeconds: 60, contentDisposition: 'attachment; filename="doc.pdf"', contentType: 'application/pdf' };
  const download = await fetch(local(await storage.createDownloadUrl(key, options)));
  assert.equal(download.status, 200);
  assert.equal(download.headers.get('content-type'), 'application/pdf');
  assert.equal(download.headers.get('content-disposition'), 'attachment; filename="doc.pdf"');
  assert.equal(await download.text(), '%PDF-1.4 demo');

  // A link signed with another key (another server process) is refused.
  const otherProcess = createLocalStorage({ directory, publicUrl: 'http://localhost:4000' });
  assert.equal((await fetch(local(await otherProcess.createDownloadUrl(key, options)))).status, 403);

  const tampered = new URL(local(await storage.createDownloadUrl(key, options)));
  tampered.searchParams.set('type', 'text/html');
  assert.equal((await fetch(tampered)).status, 403);

  assert.equal((await fetch(local(await storage.createDownloadUrl(key, { expiresInSeconds: -5 })))).status, 410);

  await storage.deleteObject(key);
  assert.equal((await fetch(local(await storage.createDownloadUrl(key, { expiresInSeconds: 60 })))).status, 404);
});

test('the development scanner blocks the EICAR test file only', async () => {
  const scanner = createDevelopmentMalwareScanner();
  const eicar = Buffer.from('X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*');
  assert.deepEqual(await scanner.scan(eicar), { infected: true, signature: 'Eicar-Test-Signature' });
  assert.deepEqual(await scanner.scan(Buffer.from('%PDF-1.4 clean')), { infected: false });
});

test('development-only providers are refused in production', () => {
  assert.throws(() => loadConfig({ NODE_ENV: 'production', STORAGE_PROVIDER: 'local' }), /STORAGE_PROVIDER=local/);
  assert.throws(() => loadConfig({ NODE_ENV: 'production', MALWARE_SCANNER: 'development' }), /MALWARE_SCANNER=development/);
  assert.throws(() => loadConfig({ NODE_ENV: 'production', EMAIL_PROVIDER: 'console' }), /EMAIL_PROVIDER=console/);
  const development = loadConfig({ NODE_ENV: 'development', STORAGE_PROVIDER: 'local', MALWARE_SCANNER: 'development', CORS_ALLOWED_ORIGINS: 'http://localhost:5173' });
  assert.equal(development.storage.provider, 'local');
  assert.deepEqual(development.http.corsAllowedOrigins, ['http://localhost:5173']);
  assert.throws(() => loadConfig({ CORS_ALLOWED_ORIGINS: 'not-an-origin' }), /CORS_ALLOWED_ORIGINS/);
});

test('console email delivery is disabled unless explicitly selected', () => {
  const pool = { query: async () => ({ rows: [], rowCount: 0 }) };
  const key = Buffer.alloc(32, 1);
  assert.equal(createConsoleEmailDelivery({ pool, provider: 'smtp', tokenEncryptionKey: key }), null);
  assert.equal(typeof createConsoleEmailDelivery({ pool, provider: 'console', tokenEncryptionKey: key, log: () => {} }), 'function');
});
