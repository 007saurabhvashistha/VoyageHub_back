import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import { createApp } from '../src/app.js';

test('versioned liveness endpoint reports the API as available', async (context) => {
  const server = createApp().listen(0, '127.0.0.1');
  await once(server, 'listening');
  context.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));

  const address = server.address();
  const response = await fetch(`http://127.0.0.1:${address.port}/v1/health/live`);

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('x-frame-options'), 'DENY');
  assert.match(response.headers.get('strict-transport-security'), /max-age=31536000/);
  assert.match(response.headers.get('content-security-policy'), /default-src 'none'/);
  assert.match(response.headers.get('content-security-policy'), /script-src 'self'/);
  const body = await response.json();
  assert.equal(body.status, 'ok');
  assert.equal(body.service, 'voyagehub-api');
  assert.equal(Number.isInteger(body.uptimeSeconds), true);
  assert.match(response.headers.get('x-request-id'), /^[0-9a-f-]{36}$/);
});

test('unknown routes return a stable JSON error envelope', async (context) => {
  const server = createApp().listen(0, '127.0.0.1');
  await once(server, 'listening');
  context.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));

  const address = server.address();
  const response = await fetch(`http://127.0.0.1:${address.port}/v1/missing`);

  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), {
    correlationId: response.headers.get('x-correlation-id'),
    error: {
      code: 'NOT_FOUND',
      message: 'The requested resource was not found.',
    },
  });
});

test('readiness reports that the database is not configured without leaking details', async (context) => {
  const server = createApp().listen(0, '127.0.0.1');
  await once(server, 'listening');
  context.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));

  const address = server.address();
  const response = await fetch(`http://127.0.0.1:${address.port}/v1/health/ready`);

  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), {
    correlationId: response.headers.get('x-correlation-id'),
    status: 'not_ready',
    checks: { database: 'not_configured' },
  });
});

test('database errors never appear in readiness or API error responses', async (context) => {
  const credential = randomUUID();
  const pool = { query: async () => { throw new Error(credential); } };
  const server = createApp({ pool }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  context.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  for (const path of ['/v1/health/ready', '/v1/auth/me']) {
    const response = await fetch(`${baseUrl}${path}`, { headers: { cookie: `lead_exchange_session=${randomUUID()}` } });
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal((await response.text()).includes(credential), false);
    assert.ok(response.status >= 400);
  }
});

test('CORS permits only configured browser origins and applies security headers to preflight', async (context) => {
  const allowedOrigin = 'https://app.example.test';
  const server = createApp({ allowedOrigins: [allowedOrigin] }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  context.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const allowed = await fetch(`${baseUrl}/v1/health/live`, { headers: { origin: allowedOrigin } });
  assert.equal(allowed.headers.get('access-control-allow-origin'), allowedOrigin);
  assert.equal(allowed.headers.get('access-control-allow-credentials'), 'true');
  const rejected = await fetch(`${baseUrl}/v1/health/live`, { headers: { origin: 'https://untrusted.example.test' } });
  assert.equal(rejected.status, 403);
  assert.equal(rejected.headers.get('access-control-allow-origin'), null);
  const body = await rejected.json();
  assert.equal(body.correlationId, rejected.headers.get('x-correlation-id'));
  const hostDerived = await fetch(`${baseUrl}/v1/health/live`, { headers: { origin: baseUrl } });
  assert.equal(hostDerived.status, 403);
  const preflight = await fetch(`${baseUrl}/v1/auth/login`, {
    method: 'OPTIONS', headers: { origin: allowedOrigin, 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type,x-csrf-token' },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('x-content-type-options'), 'nosniff');
});

test('unexpected and parser errors return correlation IDs without leaking diagnostics', async (context) => {
  const privateValue = randomUUID();
  const logs = [];
  const logger = { error: (...values) => logs.push(values) };
  const pool = { query: async () => { throw new Error(privateValue); } };
  const server = createApp({ pool, logger }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  context.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const failed = await fetch(`${baseUrl}/v1/auth/me`, { headers: { cookie: `lead_exchange_session=${randomUUID()}`, 'x-correlation-id': privateValue } });
  assert.equal(failed.status, 500);
  const body = await failed.json();
  assert.equal(body.correlationId, failed.headers.get('x-correlation-id'));
  assert.notEqual(body.correlationId, privateValue);
  assert.deepEqual(body.error, {
    code: 'INTERNAL_ERROR',
    message: 'The request could not be completed.',
    requestId: failed.headers.get('x-request-id'),
  });
  assert.equal(JSON.stringify(body).includes(privateValue), false);
  assert.equal(logs[0][1].correlationId, body.correlationId);
  assert.equal(JSON.stringify(logs).includes(privateValue), false);
  const invalid = await fetch(`${baseUrl}/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: `{${privateValue}` });
  assert.equal(invalid.status, 400);
  const invalidBody = await invalid.json();
  assert.equal(invalidBody.correlationId, invalid.headers.get('x-correlation-id'));
  assert.equal(JSON.stringify(invalidBody).includes(privateValue), false);
});

test('authentication routes enforce login and password recovery limits per IP', async (context) => {
  const server = createApp().listen(0, '127.0.0.1');
  await once(server, 'listening');
  context.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  for (const [path, limit] of [['/login', 5], ['/register', 5], ['/password-reset/request', 3], ['/mfa/challenge', 5]]) {
    for (let attempt = 0; attempt < limit; attempt += 1) {
      const response = await fetch(`${baseUrl}/v1/auth${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      assert.notEqual(response.status, 429);
    }
    const blocked = await fetch(`${baseUrl}/v1/auth${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': randomUUID() }, body: '{}' });
    assert.equal(blocked.status, 429);
    const body = await blocked.json();
    assert.equal(body.correlationId, blocked.headers.get('x-correlation-id'));
    assert.equal(body.error.code, 'RATE_LIMITED');
  }
});
