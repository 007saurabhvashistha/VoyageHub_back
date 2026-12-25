import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { performance } from 'node:perf_hooks';
import { percentile } from '../src/services/loadTest.js';

// Measures server-side latency per endpoint from the Server-Timing header (time inside the Node process,
// without network) plus the database share and query count. Local, isolated servers only: it signs in
// to the demo accounts and creates marketplace data (requests, offers, an award, hotel inventory).
//
//   node scripts/perf-bench.js --url http://localhost:4300 [--iterations 60] [--concurrency 8]
//     [--concurrent-seconds 10] [--report reports/perf.json]
//
// Start the server first with the embedded database and demo seed (see docs/runbooks/load-testing.md),
// with MARKETPLACE_READ_RATE_LIMIT_PER_MINUTE and DESTINATION_SEARCH_RATE_LIMIT_PER_MINUTE raised so
// the rate limits do not answer instead of the endpoints.
const { values: options } = parseArgs({
  options: {
    url: { type: 'string', default: 'http://localhost:4300' },
    iterations: { type: 'string', default: '60' },
    warmup: { type: 'string', default: '5' },
    concurrency: { type: 'string', default: '8' },
    'concurrent-seconds': { type: 'string', default: '10' },
    report: { type: 'string' },
  },
});

const origin = new URL(options.url).origin;
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(origin).hostname)) {
  console.error('perf-bench writes demo data and only runs against a local server.');
  process.exit(1);
}
const iterations = Number(options.iterations);
const warmup = Number(options.warmup);
const password = process.env.DEMO_PASSWORD || 'Demo@12345';

async function call(path, session, { method = 'GET', body } = {}) {
  const headers = { accept: 'application/json', 'accept-encoding': 'gzip, br' };
  if (session) headers.cookie = session.cookie;
  if (body) {
    headers['content-type'] = 'application/json';
    headers['x-csrf-token'] = session.csrfToken;
  }
  const started = performance.now();
  const response = await fetch(`${origin}${path}`, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
  const text = await response.text();
  const clientMs = performance.now() - started;
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  return { status: response.status, json, clientMs, timing: parseServerTiming(response.headers.get('server-timing')), bytes: Number(response.headers.get('content-length') ?? text.length), encoding: response.headers.get('content-encoding') };
}

function parseServerTiming(header) {
  const result = {};
  for (const part of (header ?? '').split(',')) {
    const [name, ...params] = part.trim().split(';');
    if (!name) continue;
    const entry = {};
    for (const param of params) {
      const [key, value] = param.split('=');
      if (key === 'dur') entry.dur = Number(value);
      if (key === 'desc') entry.desc = value?.replaceAll('"', '');
    }
    result[name] = entry;
  }
  return result;
}

async function login(email, businessType) {
  const response = await fetch(`${origin}/v1/auth/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password, business_type: businessType }),
  });
  if (response.status !== 200) throw new Error(`Login for ${email} failed with ${response.status}. Run the demo seed first.`);
  const body = await response.json();
  return { cookie: response.headers.get('set-cookie').split(';')[0], csrfToken: body.csrfToken };
}

const must = (result, label) => {
  if (result.status >= 300) throw new Error(`${label} failed with ${result.status}: ${JSON.stringify(result.json)}`);
  return result.json;
};

async function seed({ agency, dmc, hotel }) {
  const existing = must(await call('/v1/marketplace/requests', agency), 'list requests');
  if ((existing.requests ?? []).length >= 20) return;
  const city = must(await call('/v1/reference-data/destinations?q=jaipur', agency), 'destination search').destinations.find((item) => item.kind === 'city');
  if (!city) throw new Error('Jaipur is missing; seed destinations first.');
  const day = (offset) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);
  const deadline = new Date(Date.now() + 10 * 86400000).toISOString();
  const base = {
    destination_id: city.id, travel_start_date: day(40), travel_end_date: day(45), nights: 5, adults: 2, children: 0, infants: 0,
    group_type: 'family', hotel_category: 4, room_count: 1, meal_plan: 'breakfast', budget_min_minor: 100000, budget_max_minor: 250000,
    budget_currency: 'INR', response_deadline: deadline,
  };
  for (let index = 0; index < 24; index += 1) {
    const hotelOnly = index % 2 === 1;
    const created = must(await call('/v1/marketplace/requests', agency, { method: 'POST', body: { ...base, requirement_type: hotelOnly ? 'hotel_only' : 'itinerary', services: hotelOnly ? ['hotel'] : ['hotel', 'transfers', 'guide'] } }), 'create request');
    must(await call(`/v1/marketplace/requests/${created.request.id}/publish`, agency, { method: 'POST', body: {} }), 'publish request');
  }
  const validity = new Date(Date.now() + 5 * 86400000).toISOString();
  for (const request of must(await call('/v1/marketplace/requests', dmc), 'dmc inbox').requests) {
    await call(`/v1/marketplace/requests/${request.id}/offers`, dmc, { method: 'POST', body: {
      total_minor: 183000, currency: 'INR', inclusions: ['accommodation', 'breakfast'], exclusions: ['flights'], validity_until: validity,
      itinerary: [{ day: 1, title: 'Arrival', description: 'Transfer and check-in.' }, { day: 2, title: 'City tour', description: 'Guided visit.' }],
    } });
  }
  const inventory = [];
  for (let offset = 1; offset <= 60; offset += 1) for (const roomType of ['Standard', 'Deluxe']) inventory.push({ date: day(offset), room_type: roomType, available_rooms: 5, nightly_rate_minor: 9000, currency: 'INR' });
  await call('/v1/marketplace/hotel/inventory', hotel, { method: 'PUT', body: { inventory } });
  for (const request of must(await call('/v1/marketplace/requests', hotel), 'hotel inbox').requests) {
    await call(`/v1/marketplace/requests/${request.id}/offers`, hotel, { method: 'POST', body: {
      currency: 'INR', rate_per_night_minor: 9000, room_type: 'Deluxe', meal_plan: 'breakfast', validity_until: validity, inclusions: ['breakfast'],
    } });
  }
  const mine = must(await call('/v1/marketplace/requests', agency), 'agency list').requests;
  const target = mine.find((request) => request.requirementType !== 'hotel_only' && Number(request.offerCount ?? 1) > 0) ?? mine[0];
  const offers = must(await call(`/v1/marketplace/requests/${target.id}/offers`, agency), 'compare offers').offers ?? [];
  if (offers[0]) await call(`/v1/marketplace/requests/${target.id}/award`, agency, { method: 'POST', body: { offer_id: offers[0].id } });
}

async function measure(name, path, session) {
  for (let index = 0; index < warmup; index += 1) await call(path, session);
  const samples = [];
  for (let index = 0; index < iterations; index += 1) samples.push(await call(path, session));
  const statuses = [...new Set(samples.map((sample) => sample.status))].join('/');
  const sorted = (pick) => samples.map(pick).filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  const total = sorted((sample) => sample.timing.total?.dur);
  const db = sorted((sample) => sample.timing.db?.dur);
  const client = sorted((sample) => sample.clientMs);
  const queries = Number(/^(\d+)/.exec(samples.at(-1).timing.db?.desc ?? '')?.[1] ?? NaN);
  const round = (value) => (value == null ? null : Math.round(value * 10) / 10);
  return {
    name, path, status: statuses, queries: Number.isFinite(queries) ? queries : null,
    serverP50: round(percentile(total, 0.5)), serverP95: round(percentile(total, 0.95)),
    dbP50: round(percentile(db, 0.5)), clientP50: round(percentile(client, 0.5)),
    bytes: samples.at(-1).bytes, encoding: samples.at(-1).encoding ?? 'identity',
  };
}

async function concurrent(endpoints, concurrency, seconds) {
  const deadline = performance.now() + seconds * 1000;
  const latencies = [];
  const statuses = {};
  let next = 0;
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (performance.now() < deadline) {
      const endpoint = endpoints[next++ % endpoints.length];
      const result = await call(endpoint.path, endpoint.session);
      latencies.push(result.clientMs);
      statuses[result.status] = (statuses[result.status] ?? 0) + 1;
    }
  }));
  latencies.sort((a, b) => a - b);
  const round = (value) => Math.round(value * 10) / 10;
  return { concurrency, seconds, requests: latencies.length, requestsPerSecond: round(latencies.length / seconds), p50: round(percentile(latencies, 0.5)), p95: round(percentile(latencies, 0.95)), p99: round(percentile(latencies, 0.99)), statuses };
}

const agency = await login('agency@demo.voyagehub.test', 'agency');
const dmc = await login('dmc@demo.voyagehub.test', 'dmc');
const hotel = await login('hotel@demo.voyagehub.test', 'hotelier');
await seed({ agency, dmc, hotel });

const agencyRequests = must(await call('/v1/marketplace/requests', agency), 'agency list').requests;
const awarded = agencyRequests.find((request) => request.status === 'awarded') ?? agencyRequests[0];
const dmcRequests = must(await call('/v1/marketplace/requests', dmc), 'dmc list').requests;
const bookings = must(await call('/v1/bookings', agency), 'bookings').bookings ?? [];

const dayText = (offset) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);
const endpoints = [
  ['health.live', '/v1/health/live', null],
  ['health.ready', '/v1/health/ready', null],
  ['auth.me', '/v1/auth/me', agency],
  ['reference-data', '/v1/reference-data', agency],
  ['reference.countries', '/v1/reference-data/countries', null],
  ['reference.destinations?q=jai', '/v1/reference-data/destinations?q=jai', null],
  ['reference.destination-countries', '/v1/reference-data/destination-countries', null],
  ['agency requests list', '/v1/marketplace/requests', agency],
  ['agency request detail', `/v1/marketplace/requests/${awarded.id}`, agency],
  ['agency offer comparison', `/v1/marketplace/requests/${awarded.id}/offers`, agency],
  ['seller (dmc) requests list', '/v1/marketplace/requests', dmc],
  ['seller (dmc) request detail', `/v1/marketplace/requests/${dmcRequests[0]?.id}`, dmc],
  ['seller (dmc) offers list', '/v1/marketplace/offers', dmc],
  ['hotel requests list', '/v1/marketplace/requests', hotel],
  ['hotel inventory (60 days)', `/v1/marketplace/hotel/inventory?from=${dayText(1)}&to=${dayText(60)}`, hotel],
  ['hotel properties', '/v1/hotel-properties', hotel],
  ['notifications (agency)', '/v1/notifications', agency],
  ['notifications (dmc)', '/v1/notifications', dmc],
  ['bookings list (agency)', '/v1/bookings', agency],
  ...(bookings[0] ? [['booking detail (agency)', `/v1/bookings/${bookings[0].awardId ?? bookings[0].id}`, agency]] : []),
  ['reports agency', '/v1/reports/agency', agency],
  ['reports seller (dmc)', '/v1/reports/seller', dmc],
  ['reports hotel', '/v1/reports/hotel', hotel],
];

const rows = [];
for (const [name, path, session] of endpoints) rows.push(await measure(name, path, session));
console.table(rows.map(({ path, ...row }) => row));

const concurrency = Number(options.concurrency);
const concurrentResult = concurrency > 0 ? await concurrent([
  { path: '/v1/auth/me', session: agency },
  { path: '/v1/marketplace/requests', session: agency },
  { path: '/v1/notifications', session: dmc },
  { path: '/v1/reference-data', session: agency },
  { path: '/v1/health/ready', session: null },
], concurrency, Number(options['concurrent-seconds'])) : null;
if (concurrentResult) console.log('Concurrent mix (client-side latency):', concurrentResult);

if (options.report) {
  const reportPath = resolve(options.report);
  await mkdir(dirname(reportPath), { recursive: true });
  await writeFile(reportPath, `${JSON.stringify({ kind: 'perf_bench', target: origin, finishedAt: new Date().toISOString(), iterations, rows, concurrent: concurrentResult }, null, 2)}\n`);
  console.log(`Report written to ${reportPath}`);
}
