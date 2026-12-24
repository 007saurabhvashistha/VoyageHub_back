import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { createApp } from '../src/app.js';
import { EmbeddedPostgresPool } from '../src/db/embeddedPool.js';
import { createDestination } from '../src/services/destinations.js';

const migrationDirectory = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const migrations = await Promise.all((await readdir(migrationDirectory)).filter((name) => name.endsWith('.sql')).sort()
  .map((name) => readFile(`${migrationDirectory}${name}`, 'utf8')));
const tokenKey = randomBytes(32);
const mfaKey = randomBytes(32);
const testPassword = randomUUID();
const pools = new Map();

async function startApp(context) {
  const database = new PGlite();
  await database.waitReady;
  const pool = new EmbeddedPostgresPool(database);
  for (const migration of migrations) await pool.exec(migration);
  const country = await createDestination(pool, { kind: 'country', countryCode: 'AQ' });
  const city = await createDestination(pool, { kind: 'city', name: 'Paradise Cove', countryCode: 'AQ', parentId: country.id });
  const server = createApp({ pool, secureCookies: false, tokenEncryptionKey: tokenKey, mfaEncryptionKey: mfaKey, emailDelivery: async () => {} }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  pools.set(baseUrl, pool);
  context.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    pools.delete(baseUrl);
    await pool.end();
  });
  return { pool, baseUrl, city };
}

let accountCounter = 0;
async function registerUser(baseUrl, role, cityId) {
  accountCounter += 1;
  const email = `${role}-hotelier-perf-${accountCounter}@example.test`;
  const response = await fetch(`${baseUrl}/v1/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      full_name: `${role} User ${accountCounter}`,
      organization_name: `${role} Org ${accountCounter}`,
      email,
      country_code: 'AQ',
      business_type: role,
      ...(role === 'dmc' ? { coverage_destination_ids: [cityId] } : {}),
      ...(role === 'hotelier' ? { property_destination_id: cityId } : {}),
      password: testPassword,
    }),
  });
  assert.equal(response.status, 201);
  const account = await response.json();
  const pool = pools.get(baseUrl);
  await pool.query('UPDATE users SET email_verified_at = NOW() WHERE id = $1', [account.user.id]);
  if (role !== 'agency') {
    await pool.query("UPDATE seller_profiles SET verification_status = 'approved' WHERE organization_id = $1", [account.organization.id]);
    await pool.query("UPDATE hotel_properties SET verification_status = 'approved' WHERE organization_id = $1", [account.organization.id]);
  }
  const login = await fetch(`${baseUrl}/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: testPassword, business_type: role }),
  });
  assert.equal(login.status, 200);
  const session = await login.json();
  const cookie = login.headers.get('set-cookie').split(';')[0];
  return { account, cookie, csrfToken: session.csrfToken };
}

test('Hotelier performance endpoint computes win rate, average rate won, and response time', async (t) => {
  const { pool, baseUrl, city } = await startApp(t);
  const agency = await registerUser(baseUrl, 'agency', city.id);
  const hotelier = await registerUser(baseUrl, 'hotelier', city.id);
  const dmc = await registerUser(baseUrl, 'dmc', city.id);

  // Initial check: empty metrics
  const initialRes = await fetch(`${baseUrl}/v1/reports/hotel`, {
    headers: { cookie: hotelier.cookie },
  });
  assert.equal(initialRes.status, 200);
  const initialData = await initialRes.json();
  assert.equal(initialData.metrics.decidedOffers, 0);
  assert.equal(initialData.metrics.wins, 0);
  assert.equal(initialData.metrics.winRatePercent, null);
  assert.equal(initialData.metrics.averageRateWonMinor, null);
  assert.deepEqual(initialData.metrics.averageRateWonByCurrency, []);

  // 1. Agency creates two hotel requests
  const createHotelRequest = async (nights) => {
    const res = await fetch(`${baseUrl}/v1/marketplace/requests`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: agency.cookie, 'x-csrf-token': agency.csrfToken },
      body: JSON.stringify({
        destinations: [{ destination_id: city.id, nights }],
        requirement_type: 'hotel_only',
        nights,
        adults: 2,
        room_count: 2,
        group_type: 'family',
        services: ['hotel'],
        travel_start_date: '2026-12-01',
        travel_end_date: nights === 3 ? '2026-12-04' : '2026-12-03',
        response_deadline: new Date(Date.now() + 48 * 3600 * 1000).toISOString(),
      }),
    });
    assert.equal(res.status, 201);
    const { request } = await res.json();
    const pub = await fetch(`${baseUrl}/v1/marketplace/requests/${request.id}/publish`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: agency.cookie, 'x-csrf-token': agency.csrfToken },
      body: JSON.stringify({}),
    });
    assert.equal(pub.status, 200);
    return request;
  };

  const req1 = await createHotelRequest(3);
  const req2 = await createHotelRequest(2);

  // 2. Hotelier submits offers on both requests
  // Offer 1: rate 15000 USD per night, 2 rooms
  const offer1Res = await fetch(`${baseUrl}/v1/marketplace/requests/${req1.id}/offers`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: hotelier.cookie, 'x-csrf-token': hotelier.csrfToken },
    body: JSON.stringify({
      trip_version: 1,
      currency: 'USD',
      rate_per_night_minor: 15000,
      room_type: 'Deluxe Suite',
      room_count: 2,
      validity_until: new Date(Date.now() + 24 * 3600 * 1000).toISOString(),
    }),
  });
  assert.equal(offer1Res.status, 201);
  const { offer: offer1 } = await offer1Res.json();

  // Offer 2: rate 20000 USD per night, 2 rooms
  const offer2Res = await fetch(`${baseUrl}/v1/marketplace/requests/${req2.id}/offers`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: hotelier.cookie, 'x-csrf-token': hotelier.csrfToken },
    body: JSON.stringify({
      trip_version: 1,
      currency: 'USD',
      rate_per_night_minor: 20000,
      room_type: 'Executive Room',
      room_count: 2,
      validity_until: new Date(Date.now() + 24 * 3600 * 1000).toISOString(),
    }),
  });
  assert.equal(offer2Res.status, 201);
  const { offer: offer2 } = await offer2Res.json();

  // 3. Agency awards Offer 1 (accepted), and manually rejects Offer 2 (rejected with outcome reason)
  const awardRes = await fetch(`${baseUrl}/v1/marketplace/requests/${req1.id}/award`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: agency.cookie, 'x-csrf-token': agency.csrfToken },
    body: JSON.stringify({
      selections: [{ offer_id: offer1.id }],
    }),
  });
  assert.equal(awardRes.status, 201);

  // Directly set offer2 status to 'rejected' with reason for test isolation
  await pool.query(
    `UPDATE offers SET status = 'rejected', outcome_reason = 'Price too high for client budget' WHERE id = $1`,
    [offer2.id],
  );

  // Also seed a verified review for this award
  const awardIdResult = await pool.query(`SELECT id FROM awards WHERE offer_id = $1`, [offer1.id]);
  const awardId = awardIdResult.rows[0].id;
  await pool.query(
    `INSERT INTO organization_reviews (id, award_id, reviewer_organization_id, reviewee_organization_id, rating, created_at)
     VALUES ($1, $2, $3, $4, 5, NOW())`,
    [randomUUID(), awardId, agency.account.organization.id, hotelier.account.organization.id],
  );

  // 4. Fetch /v1/reports/hotel
  const hotelReportRes = await fetch(`${baseUrl}/v1/reports/hotel`, {
    headers: { cookie: hotelier.cookie },
  });
  assert.equal(hotelReportRes.status, 200);
  const hotelReport = await hotelReportRes.json();
  const m = hotelReport.metrics;

  assert.equal(m.decidedOffers, 2);
  assert.equal(m.wins, 1);
  assert.equal(m.winRatePercent, 50);
  assert.equal(typeof m.responseTimeMinutes, 'number');
  assert.ok(m.responseTimeMinutes >= 0);

  // Average rate won
  assert.equal(m.averageRateWonCurrency, 'USD');
  assert.equal(m.averageRateWonMinor, 15000);
  assert.equal(m.averageRateWonByCurrency.length, 1);
  assert.equal(m.averageRateWonByCurrency[0].currency, 'USD');
  assert.equal(m.averageRateWonByCurrency[0].averageRateMinor, 15000);
  assert.equal(m.averageRateWonByCurrency[0].wonCount, 1);
  // Total room nights: 3 nights * 2 rooms = 6 room nights
  assert.equal(m.averageRateWonByCurrency[0].totalRoomNights, 6);

  // Ratings
  assert.equal(m.averageRating, 5);
  assert.equal(m.ratingCount, 1);

  // Lost reasons
  assert.equal(m.lostReasons.length, 1);
  assert.equal(m.lostReasons[0].reason, 'Price too high for client budget');
  assert.equal(m.lostReasons[0].count, 1);

  // 5. Check backwards compatibility via /v1/reports/seller
  const sellerReportRes = await fetch(`${baseUrl}/v1/reports/seller`, {
    headers: { cookie: hotelier.cookie },
  });
  assert.equal(sellerReportRes.status, 200);
  const sellerData = await sellerReportRes.json();
  assert.equal(sellerData.metrics.averageRateWonMinor, 15000);
  assert.equal(sellerData.metrics.winRatePercent, 50);

  // 6. Access Control & Validation
  // Agency calling /v1/reports/hotel -> 403
  const agencyAccess = await fetch(`${baseUrl}/v1/reports/hotel`, {
    headers: { cookie: agency.cookie },
  });
  assert.equal(agencyAccess.status, 403);

  // DMC calling /v1/reports/hotel -> 403
  const dmcAccess = await fetch(`${baseUrl}/v1/reports/hotel`, {
    headers: { cookie: dmc.cookie },
  });
  assert.equal(dmcAccess.status, 403);

  // Date filter validation
  const invalidDate = await fetch(`${baseUrl}/v1/reports/hotel?from=invalid-date`, {
    headers: { cookie: hotelier.cookie },
  });
  assert.equal(invalidDate.status, 400);

  // Valid date filter excluding past data
  const futureFilter = await fetch(`${baseUrl}/v1/reports/hotel?from=2099-01-01&to=2099-01-02`, {
    headers: { cookie: hotelier.cookie },
  });
  assert.equal(futureFilter.status, 200);
  const futureData = await futureFilter.json();
  assert.equal(futureData.metrics.decidedOffers, 0);
  assert.equal(futureData.metrics.wins, 0);
});
