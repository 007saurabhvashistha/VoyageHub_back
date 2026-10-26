import { performance } from 'node:perf_hooks';

export const loadTestLimits = { maxConcurrency: 200, maxDurationSeconds: 600, requestTimeoutMs: 15000 };

// Read-only endpoints only: a load test must never create, change or delete marketplace data.
export const loadTestScenarios = {
  health: [
    { name: 'health.live', path: '/v1/health/live' },
    { name: 'health.ready', path: '/v1/health/ready' },
  ],
  public: [
    { name: 'health.ready', path: '/v1/health/ready' },
    { name: 'reference.countries', path: '/v1/reference-data/countries' },
    { name: 'reference.destinations', path: '/v1/reference-data/destinations?q=goa' },
  ],
  authenticated: [
    { name: 'auth.me', path: '/v1/auth/me', auth: true },
    { name: 'marketplace.requests', path: '/v1/marketplace/requests', auth: true },
    { name: 'notifications', path: '/v1/notifications', auth: true },
  ],
};

const loopbackHosts = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

export function resolveLoadTestTarget(rawUrl, confirmHost = null) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error('Pass a valid --url such as http://localhost:4000.');
  }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Only http and https targets are supported.');
  if (url.username || url.password) throw new Error('Do not put credentials in the target URL.');
  if (!loopbackHosts.has(url.hostname) && confirmHost !== url.hostname) {
    throw new Error(`Refusing to load test ${url.hostname} without --confirm-host ${url.hostname}. Never point this at production without an agreed test window.`);
  }
  return url.origin;
}

export function validateLoadTestOptions({ concurrency, durationSeconds, scenario, sessionCookie }) {
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > loadTestLimits.maxConcurrency) throw new Error(`--concurrency must be 1-${loadTestLimits.maxConcurrency}.`);
  if (!Number.isFinite(durationSeconds) || durationSeconds < 1 || durationSeconds > loadTestLimits.maxDurationSeconds) throw new Error(`--duration must be 1-${loadTestLimits.maxDurationSeconds} seconds.`);
  if (!loadTestScenarios[scenario]) throw new Error(`--scenario must be one of: ${Object.keys(loadTestScenarios).join(', ')}.`);
  if (loadTestScenarios[scenario].some((endpoint) => endpoint.auth) && !sessionCookie) throw new Error('The authenticated scenario needs LOAD_TEST_SESSION_COOKIE (name=value of a test account session).');
  if (sessionCookie && !/^[A-Za-z0-9_-]+=[^;\s]+$/.test(sessionCookie)) throw new Error('LOAD_TEST_SESSION_COOKIE must be a single name=value cookie.');
}

export function percentile(sortedValues, fraction) {
  if (!sortedValues.length) return null;
  const index = Math.min(sortedValues.length - 1, Math.max(0, Math.ceil(fraction * sortedValues.length) - 1));
  return sortedValues[index];
}

function summarize(name, samples) {
  const durations = samples.map((sample) => sample.ms).sort((a, b) => a - b);
  const statuses = {};
  for (const sample of samples) statuses[sample.status] = (statuses[sample.status] ?? 0) + 1;
  const failures = samples.filter((sample) => sample.status === 'error' || (sample.status >= 400 && sample.status !== 429)).length;
  const rateLimited = samples.filter((sample) => sample.status === 429).length;
  const round = (value) => (value === null ? null : Math.round(value * 10) / 10);
  return {
    name,
    requests: samples.length,
    failures,
    rateLimited,
    statuses,
    p50Ms: round(percentile(durations, 0.5)),
    p95Ms: round(percentile(durations, 0.95)),
    p99Ms: round(percentile(durations, 0.99)),
    maxMs: round(durations.at(-1) ?? null),
  };
}

export async function runLoadTest({ origin, scenario, concurrency, durationSeconds, sessionCookie = null, fetchImpl = fetch, now = () => performance.now() }) {
  const endpoints = loadTestScenarios[scenario];
  const samples = endpoints.map(() => []);
  const startedAt = now();
  const deadline = startedAt + durationSeconds * 1000;
  let next = 0;

  const worker = async () => {
    while (now() < deadline) {
      const index = next++ % endpoints.length;
      const endpoint = endpoints[index];
      const headers = { accept: 'application/json', 'user-agent': 'voyagehub-load-test' };
      if (endpoint.auth) headers.cookie = sessionCookie;
      const requestStartedAt = now();
      let status;
      try {
        const response = await fetchImpl(`${origin}${endpoint.path}`, { headers, redirect: 'manual', signal: AbortSignal.timeout(loadTestLimits.requestTimeoutMs) });
        await response.arrayBuffer().catch(() => {});
        status = response.status;
      } catch {
        status = 'error';
      }
      samples[index].push({ status, ms: now() - requestStartedAt });
    }
  };

  await Promise.all(Array.from({ length: concurrency }, worker));
  const elapsedSeconds = Math.max((now() - startedAt) / 1000, 0.001);
  const endpointsSummary = endpoints.map((endpoint, index) => summarize(endpoint.name, samples[index]));
  const overall = summarize('overall', samples.flat());
  return { scenario, concurrency, durationSeconds, elapsedSeconds: Math.round(elapsedSeconds * 10) / 10, requestsPerSecond: Math.round((overall.requests / elapsedSeconds) * 10) / 10, overall, endpoints: endpointsSummary };
}

export function evaluateLoadTest(report, { maxP95Ms, maxErrorRate }) {
  const problems = [];
  const errorRate = report.overall.requests ? report.overall.failures / report.overall.requests : 1;
  if (!report.overall.requests) problems.push('No requests completed.');
  if (errorRate > maxErrorRate) problems.push(`Error rate ${(errorRate * 100).toFixed(2)}% is above ${(maxErrorRate * 100).toFixed(2)}%.`);
  if (report.overall.p95Ms !== null && report.overall.p95Ms > maxP95Ms) problems.push(`p95 latency ${report.overall.p95Ms} ms is above ${maxP95Ms} ms.`);
  const unauthorized = report.endpoints.filter((endpoint) => endpoint.statuses[401] || endpoint.statuses[403]);
  if (unauthorized.length) problems.push(`Authentication failed for ${unauthorized.map((endpoint) => endpoint.name).join(', ')}; refresh LOAD_TEST_SESSION_COOKIE.`);
  return { passed: problems.length === 0, errorRate, problems };
}
