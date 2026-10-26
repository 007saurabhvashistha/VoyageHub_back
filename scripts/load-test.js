import 'dotenv/config';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { evaluateLoadTest, resolveLoadTestTarget, runLoadTest, validateLoadTestOptions } from '../src/services/loadTest.js';

// Usage: npm run load:test -- --url http://localhost:4000 [--scenario health|public|authenticated]
//   [--concurrency 20] [--duration 30] [--max-p95-ms 800] [--max-error-rate 0.01] [--report reports/load.json]
//   [--confirm-host staging.example.com]
// Sends GET requests only. Remote hosts need --confirm-host matching the hostname. For the authenticated
// scenario set LOAD_TEST_SESSION_COOKIE to a test account's session cookie (name=value); it is never printed.
const { values: options } = parseArgs({
  options: {
    url: { type: 'string', default: process.env.LOAD_TEST_URL ?? 'http://localhost:4000' },
    scenario: { type: 'string', default: 'public' },
    concurrency: { type: 'string', default: '20' },
    duration: { type: 'string', default: '30' },
    'max-p95-ms': { type: 'string', default: '800' },
    'max-error-rate': { type: 'string', default: '0.01' },
    'confirm-host': { type: 'string' },
    report: { type: 'string' },
  },
});

try {
  const origin = resolveLoadTestTarget(options.url, options['confirm-host'] ?? null);
  const sessionCookie = process.env.LOAD_TEST_SESSION_COOKIE?.trim() || null;
  const settings = { concurrency: Number(options.concurrency), durationSeconds: Number(options.duration), scenario: options.scenario, sessionCookie };
  validateLoadTestOptions(settings);
  const maxP95Ms = Number(options['max-p95-ms']);
  const maxErrorRate = Number(options['max-error-rate']);
  if (!(maxP95Ms > 0) || !(maxErrorRate >= 0 && maxErrorRate <= 1)) throw new Error('--max-p95-ms must be positive and --max-error-rate between 0 and 1.');

  console.log(`Load test: ${settings.scenario} against ${origin}, ${settings.concurrency} concurrent clients for ${settings.durationSeconds}s.`);
  const report = await runLoadTest({ origin, ...settings });
  const verdict = evaluateLoadTest(report, { maxP95Ms, maxErrorRate });

  console.table([...report.endpoints, report.overall].map(({ name, requests, failures, rateLimited, p50Ms, p95Ms, p99Ms, maxMs }) => ({ name, requests, failures, rateLimited, p50Ms, p95Ms, p99Ms, maxMs })));
  console.log(`${report.requestsPerSecond} requests/s over ${report.elapsedSeconds}s.`);
  if (report.overall.rateLimited) console.log(`${report.overall.rateLimited} responses were rate limited (429). That is expected protection, not a failure; lower --concurrency to measure throughput below the limits.`);

  if (options.report) {
    const reportPath = resolve(options.report);
    await mkdir(dirname(reportPath), { recursive: true });
    await writeFile(reportPath, `${JSON.stringify({ kind: 'load_test', target: origin, finishedAt: new Date().toISOString(), thresholds: { maxP95Ms, maxErrorRate }, verdict, ...report }, null, 2)}\n`);
    console.log(`Report written to ${reportPath}`);
  }

  if (verdict.passed) {
    console.log('Load test PASSED.');
  } else {
    console.error('Load test FAILED:');
    for (const problem of verdict.problems) console.error(`  - ${problem}`);
    process.exitCode = 1;
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
