import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { evaluateLoadTest, loadTestScenarios, percentile, resolveLoadTestTarget, runLoadTest, validateLoadTestOptions } from '../src/services/loadTest.js';

test('load test refuses remote targets unless the host is confirmed and rejects credentials in the URL', () => {
  assert.equal(resolveLoadTestTarget('http://localhost:4000/anything'), 'http://localhost:4000');
  assert.equal(resolveLoadTestTarget('http://127.0.0.1:4000'), 'http://127.0.0.1:4000');
  assert.throws(() => resolveLoadTestTarget('https://api.voyagehub.example'), /--confirm-host api\.voyagehub\.example/);
  assert.throws(() => resolveLoadTestTarget('https://api.voyagehub.example', 'other.example'), /Refusing/);
  assert.equal(resolveLoadTestTarget('https://staging.voyagehub.example', 'staging.voyagehub.example'), 'https://staging.voyagehub.example');
  assert.throws(() => resolveLoadTestTarget('http://user:secret@localhost:4000'), /credentials/);
  assert.throws(() => resolveLoadTestTarget('ftp://localhost'), /http and https/);
  assert.throws(() => resolveLoadTestTarget('not a url'), /valid --url/);
});

test('load test options are bounded and every scenario is read-only', () => {
  const base = { concurrency: 5, durationSeconds: 5, scenario: 'public', sessionCookie: null };
  assert.doesNotThrow(() => validateLoadTestOptions(base));
  assert.throws(() => validateLoadTestOptions({ ...base, concurrency: 0 }), /concurrency/);
  assert.throws(() => validateLoadTestOptions({ ...base, concurrency: 201 }), /concurrency/);
  assert.throws(() => validateLoadTestOptions({ ...base, durationSeconds: 601 }), /duration/);
  assert.throws(() => validateLoadTestOptions({ ...base, scenario: 'writes' }), /scenario/);
  assert.throws(() => validateLoadTestOptions({ ...base, scenario: 'authenticated' }), /LOAD_TEST_SESSION_COOKIE/);
  assert.throws(() => validateLoadTestOptions({ ...base, scenario: 'authenticated', sessionCookie: 'a=b; other=c' }), /single/);
  assert.doesNotThrow(() => validateLoadTestOptions({ ...base, scenario: 'authenticated', sessionCookie: 'lead_exchange_session=abc123' }));
  for (const endpoints of Object.values(loadTestScenarios)) {
    for (const endpoint of endpoints) assert.match(endpoint.path, /^\/v1\//);
  }
  assert.equal(percentile([], 0.95), null);
  assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.95), 10);
  assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.5), 5);
});

test('load test runner sends only GET requests, sends the cookie only to authenticated endpoints and reports failures', async (context) => {
  const seen = [];
  const server = createServer((request, response) => {
    seen.push({ method: request.method, url: request.url, cookie: request.headers.cookie ?? null });
    if (request.url === '/v1/notifications') {
      response.writeHead(429).end();
      return;
    }
    response.writeHead(request.url === '/v1/marketplace/requests' ? 500 : 200, { 'content-type': 'application/json' }).end('{}');
  });
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  context.after(() => new Promise((resolveClose) => server.close(resolveClose)));
  const origin = `http://127.0.0.1:${server.address().port}`;

  const report = await runLoadTest({ origin, scenario: 'authenticated', concurrency: 3, durationSeconds: 1, sessionCookie: 'lead_exchange_session=test-token' });
  assert.ok(report.overall.requests >= 3);
  assert.ok(seen.every((item) => item.method === 'GET'));
  assert.ok(seen.every((item) => item.cookie === 'lead_exchange_session=test-token'));
  const byName = Object.fromEntries(report.endpoints.map((endpoint) => [endpoint.name, endpoint]));
  assert.equal(byName['auth.me'].failures, 0);
  assert.equal(byName['marketplace.requests'].failures, byName['marketplace.requests'].requests);
  assert.equal(byName.notifications.failures, 0);
  assert.equal(byName.notifications.rateLimited, byName.notifications.requests);
  assert.equal(evaluateLoadTest(report, { maxP95Ms: 10000, maxErrorRate: 0.01 }).passed, false);

  seen.length = 0;
  const publicReport = await runLoadTest({ origin, scenario: 'health', concurrency: 2, durationSeconds: 1 });
  assert.ok(seen.every((item) => item.cookie === null));
  const verdict = evaluateLoadTest(publicReport, { maxP95Ms: 10000, maxErrorRate: 0.01 });
  assert.deepEqual(verdict.problems, []);
  assert.equal(verdict.passed, true);
  assert.equal(evaluateLoadTest({ ...publicReport, overall: { ...publicReport.overall, p95Ms: 900 } }, { maxP95Ms: 800, maxErrorRate: 0.01 }).passed, false);
});
