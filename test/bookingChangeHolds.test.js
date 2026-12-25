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
import { bookingChangeSchema } from '../src/services/bookingChanges.js';
import { config } from '../src/config/index.js';
import { groupTypes } from '../src/config/referenceData.js';

const migrationDirectory = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const migrations = await Promise.all((await readdir(migrationDirectory)).filter((name) => name.endsWith('.sql')).sort()
  .map((name) => readFile(`${migrationDirectory}${name}`, 'utf8')));
const tokenKey = randomBytes(32);
const mfaKey = randomBytes(32);
const guestKey = randomBytes(32);
const testPassword = randomUUID();
const pools = new Map();
const day = (offset) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);

async function startApp(context) {
  const database = new PGlite();
  await database.waitReady;
  const pool = new EmbeddedPostgresPool(database);
  for (const migration of migrations) await pool.exec(migration);
  const country = await createDestination(pool, { kind: 'country', countryCode: 'AQ' });
  const city = await createDestination(pool, { kind: 'city', name: 'Change Place', countryCode: 'AQ', parentId: country.id });
  const server = createApp({ pool, secureCookies: false, tokenEncryptionKey: tokenKey, mfaEncryptionKey: mfaKey, guestDataEncryptionKey: guestKey, emailDelivery: async () => {} }).listen(0, '127.0.0.1');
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
async function register(baseUrl, { role, property = null }) {
  accountCounter += 1;
  const email = `change-${accountCounter}-${role}@example.test`;
  const response = await fetch(`${baseUrl}/v1/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      full_name: `Person ${accountCounter}`, organization_name: `Org ${accountCounter}`, email, country_code: 'AQ', business_type: role,
      property_destination_id: property, password: testPassword,
    }),
  });
  assert.equal(response.status, 201, await response.clone().text());
  const account = await response.json();
  const pool = pools.get(baseUrl);
  await pool.query('UPDATE users SET email_verified_at = NOW() WHERE id = $1', [account.user.id]);
  if (role !== 'agency') {
    await pool.query("UPDATE seller_profiles SET verification_status = 'approved' WHERE organization_id = $1", [account.organization.id]);
    await pool.query("UPDATE hotel_properties SET verification_status = 'approved' WHERE organization_id = $1", [account.organization.id]);
  }
  const login = await fetch(`${baseUrl}/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password: testPassword, business_type: role }) });
  assert.equal(login.status, 200);
  return { session: await login.json(), cookie: login.headers.get('set-cookie').split(';')[0], organizationId: account.organization.id, userId: account.user.id };
}

async function api(baseUrl, path, account, { method = 'GET', body } = {}) {
  const headers = { cookie: account.cookie };
  if (method !== 'GET') {
    headers['content-type'] = 'application/json';
    headers['x-csrf-token'] = account.session.csrfToken;
  }
  const response = await fetch(`${baseUrl}${path}`, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { response, body: response.status === 204 ? null : await response.json() };
}

function hotelRequest(cityId, trip) {
  return {
    destination_id: cityId, adults: 2, children: 0, infants: 0, group_type: groupTypes[0].value, hotel_category: 4, room_count: 1,
    meal_plan: 'breakfast', services: ['hotel'], budget_min_minor: 100000, budget_max_minor: 250000, budget_currency: 'USD',
    response_deadline: new Date(Date.now() + 48 * 3600000).toISOString(), requirement_type: 'hotel_only', ...trip,
  };
}

async function publishRequest(baseUrl, agency, cityId, trip) {
  const draft = await api(baseUrl, '/v1/marketplace/requests', agency, { method: 'POST', body: hotelRequest(cityId, trip) });
  assert.equal(draft.response.status, 201, JSON.stringify(draft.body));
  const requestId = draft.body.request.id;
  const published = await api(baseUrl, `/v1/marketplace/requests/${requestId}/publish`, agency, { method: 'POST', body: {} });
  assert.equal(published.response.status, 200, JSON.stringify(published.body));
  return requestId;
}

const offerBody = (extra = {}) => ({ rate_per_night_minor: 18500, room_type: 'Standard', currency: config.defaultCurrency, validity_until: new Date(Date.now() + 5 * 86400000).toISOString(), room_count: 1, ...extra });
const guests = [{ full_name: 'Asha Rao', traveller_type: 'adult', nationality: 'IN', room_number: 1 }, { full_name: 'Vikram Rao', traveller_type: 'adult', nationality: 'IN', room_number: 1 }];

async function bookedHotel(baseUrl, agency, hotel, cityId, trip, arrival, departure) {
  const requestId = await publishRequest(baseUrl, agency, cityId, trip);
  const offer = await api(baseUrl, `/v1/marketplace/requests/${requestId}/offers`, hotel, { method: 'POST', body: offerBody() });
  assert.equal(offer.response.status, 201, JSON.stringify(offer.body));
  const awarded = await api(baseUrl, `/v1/marketplace/requests/${requestId}/award`, agency, { method: 'POST', body: { offer_id: offer.body.offer.id } });
  assert.equal(awarded.response.status, 201, JSON.stringify(awarded.body));
  const awardId = awarded.body.award.id;
  const confirmed = await api(baseUrl, `/v1/bookings/${awardId}/confirm`, agency, { method: 'POST', body: { guests, lead_guest_index: 0, arrival_date: arrival, departure_date: departure } });
  assert.equal(confirmed.response.status, 201, JSON.stringify(confirmed.body));
  return awardId;
}

test('booking changes cannot propose travel dates in the past; today is allowed', () => {
  const amendment = (start, end) => bookingChangeSchema.safeParse({ change_type: 'amendment', message: 'Please move the trip.', proposed_changes: { travel_start_date: start, travel_end_date: end, nights: 2 } });
  assert.equal(amendment(day(-1), day(1)).success, false);
  assert.equal(amendment(day(0), day(2)).success, true);
  assert.equal(amendment(day(10), day(12)).success, true);
});

test('an accepted amendment moves the hotel room hold, or is refused when the new nights are unavailable', async (context) => {
  const { pool, baseUrl, city } = await startApp(context);
  const agency = await register(baseUrl, { role: 'agency' });
  const hotel = await register(baseUrl, { role: 'hotelier', property: city.id });
  // One Standard room per night: the booking's own hold uses the whole inventory.
  for (let offset = 30; offset < 40; offset += 1) {
    await pool.query(
      `INSERT INTO hotel_room_inventory (id, organization_id, inventory_date, room_type, available_rooms, currency)
       VALUES ($1, $2, $3, 'Standard', 1, $4)`,
      [randomUUID(), hotel.organizationId, day(offset), config.defaultCurrency],
    );
  }
  const awardId = await bookedHotel(baseUrl, agency, hotel, city.id, { travel_start_date: day(30), travel_end_date: day(33), nights: 3 }, day(30), day(33));
  const holdRow = async () => (await pool.query('SELECT status, rooms, start_date::text AS start_date, end_date::text AS end_date FROM hotel_room_holds WHERE award_id = $1', [awardId])).rows[0];
  assert.deepEqual(await holdRow(), { status: 'confirmed', rooms: 1, start_date: day(30), end_date: day(33) });

  const propose = (body) => api(baseUrl, `/v1/bookings/${awardId}/changes`, agency, { method: 'POST', body: { change_type: 'amendment', message: 'Please change the booking.', proposed_changes: body } });
  const accept = (changeId) => api(baseUrl, `/v1/bookings/${awardId}/changes/${changeId}/accept`, hotel, { method: 'POST', body: {} });
  const decline = (changeId) => api(baseUrl, `/v1/bookings/${awardId}/changes/${changeId}/decline`, hotel, { method: 'POST', body: {} });

  // Proposing past dates is a validation error.
  assert.equal((await propose({ travel_start_date: day(-2), travel_end_date: day(1), nights: 3 })).response.status, 400);

  // Shifting by a night overlaps nights this booking already holds; only the new night needs free inventory.
  const shift = await propose({ travel_start_date: day(31), travel_end_date: day(34), nights: 3 });
  assert.equal(shift.response.status, 201, JSON.stringify(shift.body));
  const shifted = await accept(shift.body.change.id);
  assert.equal(shifted.response.status, 200, JSON.stringify(shifted.body));
  assert.deepEqual(await holdRow(), { status: 'confirmed', rooms: 1, start_date: day(31), end_date: day(34) });

  // A second room is not available: refused with nothing changed and the change still pending.
  const moreRooms = await propose({ room_count: 2 });
  assert.equal(moreRooms.response.status, 201);
  const refused = await accept(moreRooms.body.change.id);
  assert.equal(refused.response.status, 409);
  assert.equal(refused.body.error.code, 'ROOMS_UNAVAILABLE');
  assert.deepEqual(await holdRow(), { status: 'confirmed', rooms: 1, start_date: day(31), end_date: day(34) });
  const booking = await api(baseUrl, `/v1/bookings/${awardId}`, agency);
  assert.equal(booking.body.booking.roomCount, 1);
  assert.equal(booking.body.booking.changes.find((change) => change.id === moreRooms.body.change.id).status, 'pending');
  await decline(moreRooms.body.change.id);

  // Nights without configured inventory are refused.
  const noInventory = await propose({ travel_start_date: day(38), travel_end_date: day(41), nights: 3 });
  const noInventoryAnswer = await accept(noInventory.body.change.id);
  assert.equal(noInventoryAnswer.response.status, 409);
  assert.equal(noInventoryAnswer.body.error.code, 'ROOMS_UNAVAILABLE');
  await decline(noInventory.body.change.id);

  // A stop-sell block on a new night is refused.
  await pool.query(
    "INSERT INTO hotel_blocked_dates (id, organization_id, room_type, start_date, end_date, created_by) VALUES ($1, $2, NULL, $3, $3, $4)",
    [randomUUID(), hotel.organizationId, day(35), hotel.userId],
  );
  const blocked = await propose({ travel_start_date: day(34), travel_end_date: day(36), nights: 2 });
  const blockedAnswer = await accept(blocked.body.change.id);
  assert.equal(blockedAnswer.response.status, 409);
  assert.equal(blockedAnswer.body.error.code, 'HOTEL_DATES_BLOCKED');
  assert.deepEqual(await holdRow(), { status: 'confirmed', rooms: 1, start_date: day(31), end_date: day(34) });
  await decline(blocked.body.change.id);

  // The nights released by the move are free for other bookings again.
  const free = await pool.query(
    `SELECT COALESCE(SUM(rooms), 0)::int AS rooms FROM hotel_room_holds
     WHERE organization_id = $1 AND status IN ('held', 'confirmed', 'booked') AND start_date <= $2 AND end_date > $2`,
    [hotel.organizationId, day(30)],
  );
  assert.equal(free.rows[0].rooms, 0);
});

test('a nights-only change on a month-only booking moves the guest departure and retention dates', async (context) => {
  const { pool, baseUrl, city } = await startApp(context);
  const agency = await register(baseUrl, { role: 'agency' });
  const hotel = await register(baseUrl, { role: 'hotelier', property: city.id });
  const month = day(60).slice(0, 7);
  const arrival = `${month}-10`;
  const departure = new Date(Date.parse(`${arrival}T00:00:00Z`) + 3 * 86400000).toISOString().slice(0, 10);
  const longer = new Date(Date.parse(`${arrival}T00:00:00Z`) + 5 * 86400000).toISOString().slice(0, 10);
  const awardId = await bookedHotel(baseUrl, agency, hotel, city.id, { travel_month: month, nights: 3 }, arrival, departure);

  const change = await api(baseUrl, `/v1/bookings/${awardId}/changes`, agency, { method: 'POST', body: { change_type: 'amendment', message: 'Please add two nights.', proposed_changes: { nights: 5 } } });
  assert.equal(change.response.status, 201, JSON.stringify(change.body));
  const accepted = await api(baseUrl, `/v1/bookings/${awardId}/changes/${change.body.change.id}/accept`, hotel, { method: 'POST', body: {} });
  assert.equal(accepted.response.status, 200, JSON.stringify(accepted.body));
  assert.equal(accepted.body.booking.nights, 5);
  assert.equal(accepted.body.booking.guestDetails.tripEndDate, longer);
  const details = await api(baseUrl, `/v1/bookings/${awardId}/guest-details`, hotel);
  assert.deepEqual([details.body.guestDetails.arrival.date, details.body.guestDetails.departure.date], [arrival, longer]);
});

test('hotel offers and revisions are refused for nights the hotel has blocked', async (context) => {
  const { pool, baseUrl, city } = await startApp(context);
  const agency = await register(baseUrl, { role: 'agency' });
  const hotel = await register(baseUrl, { role: 'hotelier', property: city.id });
  const requestId = await publishRequest(baseUrl, agency, city.id, { travel_start_date: day(30), travel_end_date: day(33), nights: 3 });
  const block = (roomType, start, end) => pool.query(
    'INSERT INTO hotel_blocked_dates (id, organization_id, room_type, start_date, end_date, created_by) VALUES ($1, $2, $3, $4, $5, $6)',
    [randomUUID(), hotel.organizationId, roomType, start, end, hotel.userId],
  );
  await block('Standard', day(31), day(31));
  await block(null, day(33), day(36)); // checkout day only: not a stay night
  const submit = (body) => api(baseUrl, `/v1/marketplace/requests/${requestId}/offers`, hotel, { method: 'POST', body });

  const standard = await submit(offerBody({ room_type: 'standard' }));
  assert.equal(standard.response.status, 409);
  assert.equal(standard.body.error.code, 'HOTEL_DATES_BLOCKED');
  const optionStandard = await submit(offerBody({ room_type: 'Deluxe', options: [{ label: 'Budget', room_type: 'Standard', rate_per_night_minor: 15000 }], option_label: 'Main' }));
  assert.equal(optionStandard.response.status, 409);
  assert.equal(optionStandard.body.error.code, 'HOTEL_DATES_BLOCKED');
  const deluxe = await submit(offerBody({ room_type: 'Deluxe' }));
  assert.equal(deluxe.response.status, 201, JSON.stringify(deluxe.body));

  const revise = (body) => api(baseUrl, `/v1/marketplace/offers/${deluxe.body.offer.id}`, hotel, { method: 'PUT', body });
  const revisedStandard = await revise(offerBody({ room_type: 'Standard' }));
  assert.equal(revisedStandard.response.status, 409);
  assert.equal(revisedStandard.body.error.code, 'HOTEL_DATES_BLOCKED');
  assert.equal((await revise(offerBody({ room_type: 'Deluxe', rate_per_night_minor: 17000 }))).response.status, 200);

  // A whole-property block on a stay night refuses every room type.
  await block(null, day(32), day(32));
  const revisedBlocked = await revise(offerBody({ room_type: 'Deluxe', rate_per_night_minor: 16000 }));
  assert.equal(revisedBlocked.response.status, 409);
  assert.equal(revisedBlocked.body.error.code, 'HOTEL_DATES_BLOCKED');
});
