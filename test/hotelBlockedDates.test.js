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
import { applyBlocksToInventory, blockCovers } from '../src/services/hotelBlockedDates.js';
import { config } from '../src/config/index.js';
import { groupTypes, requirementTypes } from '../src/config/referenceData.js';

const migrationDirectory = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const migrations = await Promise.all((await readdir(migrationDirectory)).filter((name) => name.endsWith('.sql')).sort()
  .map((name) => readFile(`${migrationDirectory}${name}`, 'utf8')));
const tokenKey = randomBytes(32);
const mfaKey = randomBytes(32);
const testPassword = randomUUID();
const pools = new Map();
const day = (offset) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);

async function startApp(context) {
  const database = new PGlite();
  await database.waitReady;
  const pool = new EmbeddedPostgresPool(database);
  for (const migration of migrations) await pool.exec(migration);
  const country = await createDestination(pool, { kind: 'country', countryCode: 'AQ' });
  const city = await createDestination(pool, { kind: 'city', name: 'Block Place', countryCode: 'AQ', parentId: country.id });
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
async function register(baseUrl, { role, property = null }) {
  accountCounter += 1;
  const email = `blocked-${accountCounter}-${role}@example.test`;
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

test('blocked date helpers mark covered inventory rows and keep the configured count', () => {
  const blocks = [{ id: 'b1', roomType: null, startDate: '2027-01-10', endDate: '2027-01-11' }, { id: 'b2', roomType: 'Deluxe', startDate: '2027-01-12', endDate: '2027-01-12' }];
  assert.equal(blockCovers(blocks[0], '2027-01-11', 'Any'), true);
  assert.equal(blockCovers(blocks[0], '2027-01-12', 'Any'), false);
  assert.equal(blockCovers(blocks[1], '2027-01-12', ' deluxe '), true);
  assert.equal(blockCovers(blocks[1], '2027-01-12', 'Standard'), false);
  const rows = applyBlocksToInventory([
    { date: '2027-01-10', roomType: 'Standard', availableRooms: 4 },
    { date: '2027-01-12', roomType: 'Standard', availableRooms: 5 },
    { date: '2027-01-12', roomType: 'Deluxe', availableRooms: 2 },
  ], blocks);
  assert.deepEqual(rows.map((row) => [row.availableRooms, row.configuredRooms, row.blocked, row.blockId]), [[0, 4, true, 'b1'], [5, 5, false, null], [0, 2, true, 'b2']]);
});

test('hoteliers create, list and delete blocked dates; inventory reads show blocked days', async (context) => {
  const { pool, baseUrl, city } = await startApp(context);
  const hotel = await register(baseUrl, { role: 'hotelier', property: city.id });
  const otherHotel = await register(baseUrl, { role: 'hotelier', property: city.id });
  const agency = await register(baseUrl, { role: 'agency' });

  const inventoryRows = [0, 1, 2, 3].flatMap((offset) => ['Standard', 'Deluxe'].map((roomType) => ({
    date: day(30 + offset), room_type: roomType, available_rooms: 4, nightly_rate_minor: 10000, currency: config.defaultCurrency,
  })));
  const saved = await api(baseUrl, '/v1/marketplace/hotel/inventory', hotel, { method: 'PUT', body: { inventory: inventoryRows } });
  assert.equal(saved.response.status, 200);

  const whole = await api(baseUrl, '/v1/marketplace/hotel/blocked-dates', hotel, { method: 'POST', body: { start_date: day(30), end_date: day(31), reason: ' Renovation ' } });
  assert.equal(whole.response.status, 201, JSON.stringify(whole.body));
  assert.equal(whole.body.block.roomType, null);
  assert.equal(whole.body.block.reason, 'Renovation');
  assert.equal(whole.body.block.startDate, day(30));
  assert.equal(whole.body.block.endDate, day(31));
  assert.equal(whole.body.block.createdBy, hotel.userId);
  const roomOnly = await api(baseUrl, '/v1/marketplace/hotel/blocked-dates', hotel, { method: 'POST', body: { start_date: day(33), end_date: day(33), room_type: 'deluxe', reason: '' } });
  assert.equal(roomOnly.response.status, 201);
  assert.equal(roomOnly.body.block.reason, null);
  // Overlapping blocks are allowed.
  const overlap = await api(baseUrl, '/v1/marketplace/hotel/blocked-dates', hotel, { method: 'POST', body: { start_date: day(31), end_date: day(31) } });
  assert.equal(overlap.response.status, 201);

  const listed = await api(baseUrl, `/v1/marketplace/hotel/blocked-dates?from=${day(0)}&to=${day(60)}`, hotel);
  assert.equal(listed.response.status, 200);
  assert.deepEqual(listed.body.blocks.map((block) => block.id), [whole.body.block.id, overlap.body.block.id, roomOnly.body.block.id]);
  const defaultWindow = await api(baseUrl, '/v1/marketplace/hotel/blocked-dates', hotel);
  assert.equal(defaultWindow.body.blocks.length, 3);
  const outside = await api(baseUrl, `/v1/marketplace/hotel/blocked-dates?from=${day(40)}&to=${day(50)}`, hotel);
  assert.equal(outside.body.blocks.length, 0);

  const inventory = await api(baseUrl, `/v1/marketplace/hotel/inventory?from=${day(30)}&to=${day(33)}`, hotel);
  assert.equal(inventory.response.status, 200);
  const cell = (offset, roomType) => inventory.body.inventory.find((row) => row.date === day(offset) && row.roomType === roomType);
  assert.deepEqual([cell(30, 'Standard').blocked, cell(30, 'Standard').availableRooms, cell(30, 'Standard').configuredRooms], [true, 0, 4]);
  assert.equal(cell(31, 'Deluxe').blocked, true);
  assert.deepEqual([cell(32, 'Standard').blocked, cell(32, 'Standard').availableRooms], [false, 4]);
  assert.deepEqual([cell(33, 'Deluxe').blocked, cell(33, 'Deluxe').availableRooms, cell(33, 'Deluxe').blockId], [true, 0, roomOnly.body.block.id]);
  assert.equal(cell(33, 'Standard').blocked, false);
  assert.equal(inventory.body.blocks.length, 3);
  // Stored inventory is untouched, so unblocking restores availability.
  const stored = await pool.query('SELECT MIN(available_rooms)::int AS rooms FROM hotel_room_inventory WHERE organization_id = $1', [hotel.organizationId]);
  assert.equal(stored.rows[0].rooms, 4);

  // Another hotel cannot see or delete these blocks.
  const otherList = await api(baseUrl, '/v1/marketplace/hotel/blocked-dates', otherHotel);
  assert.equal(otherList.body.blocks.length, 0);
  const otherDelete = await api(baseUrl, `/v1/marketplace/hotel/blocked-dates/${whole.body.block.id}`, otherHotel, { method: 'DELETE' });
  assert.equal(otherDelete.response.status, 404);
  const otherInventory = await api(baseUrl, `/v1/marketplace/hotel/inventory?from=${day(30)}&to=${day(33)}`, otherHotel);
  assert.equal(otherInventory.body.blocks.length, 0);

  // Non-hoteliers are rejected.
  assert.equal((await api(baseUrl, '/v1/marketplace/hotel/blocked-dates', agency)).response.status, 403);
  const agencyCreate = await api(baseUrl, '/v1/marketplace/hotel/blocked-dates', agency, { method: 'POST', body: { start_date: day(30), end_date: day(31) } });
  assert.equal(agencyCreate.response.status, 403);
  assert.equal(agencyCreate.body.error.code, 'ROLE_FORBIDDEN');
  assert.equal((await api(baseUrl, `/v1/marketplace/hotel/blocked-dates/${whole.body.block.id}`, agency, { method: 'DELETE' })).response.status, 403);

  // Staff without profile.manage can read but not write.
  await pool.query("UPDATE organization_memberships SET access_role = 'member' WHERE organization_id = $1 AND user_id = $2", [hotel.organizationId, hotel.userId]);
  assert.equal((await api(baseUrl, '/v1/marketplace/hotel/blocked-dates', hotel)).response.status, 200);
  const staffCreate = await api(baseUrl, '/v1/marketplace/hotel/blocked-dates', hotel, { method: 'POST', body: { start_date: day(30), end_date: day(31) } });
  assert.equal(staffCreate.response.status, 403);
  assert.equal(staffCreate.body.error.code, 'PERMISSION_DENIED');
  assert.equal((await api(baseUrl, `/v1/marketplace/hotel/blocked-dates/${whole.body.block.id}`, hotel, { method: 'DELETE' })).response.status, 403);
  await pool.query("UPDATE organization_memberships SET access_role = 'owner' WHERE organization_id = $1 AND user_id = $2", [hotel.organizationId, hotel.userId]);

  // Delete removes the block and the inventory reads unblocked again.
  const deleted = await api(baseUrl, `/v1/marketplace/hotel/blocked-dates/${whole.body.block.id}`, hotel, { method: 'DELETE' });
  assert.equal(deleted.response.status, 204);
  assert.equal((await api(baseUrl, `/v1/marketplace/hotel/blocked-dates/${whole.body.block.id}`, hotel, { method: 'DELETE' })).response.status, 404);
  assert.equal((await api(baseUrl, '/v1/marketplace/hotel/blocked-dates/not-a-uuid', hotel, { method: 'DELETE' })).response.status, 404);
  const afterDelete = await api(baseUrl, `/v1/marketplace/hotel/inventory?from=${day(30)}&to=${day(30)}`, hotel);
  assert.ok(afterDelete.body.inventory.every((row) => !row.blocked && row.availableRooms === 4));
});

test('blocked date validation rejects bad and past ranges', async (context) => {
  const { baseUrl, city } = await startApp(context);
  const hotel = await register(baseUrl, { role: 'hotelier', property: city.id });
  const create = (body) => api(baseUrl, '/v1/marketplace/hotel/blocked-dates', hotel, { method: 'POST', body });
  const cases = [
    {},
    { start_date: 'tomorrow', end_date: day(2) },
    { start_date: day(5), end_date: day(4) },
    { start_date: day(-10), end_date: day(-1) },
    { start_date: day(1), end_date: day(400) },
    { start_date: day(1), end_date: day(2), room_type: 'x' },
    { start_date: day(1), end_date: day(2), reason: 'r'.repeat(201) },
    { start_date: day(1), end_date: day(2), unexpected: true },
  ];
  for (const body of cases) {
    const result = await create(body);
    assert.equal(result.response.status, 400, JSON.stringify(body));
    assert.equal(result.body.error.code, 'VALIDATION_ERROR');
  }
  // A block already in progress (started yesterday) is allowed; the longest span is 366 days.
  assert.equal((await create({ start_date: day(-1), end_date: day(1) })).response.status, 201);
  assert.equal((await create({ start_date: day(1), end_date: day(366) })).response.status, 201);
  assert.equal((await api(baseUrl, `/v1/marketplace/hotel/blocked-dates?from=${day(5)}&to=${day(1)}`, hotel)).response.status, 400);
  assert.equal((await api(baseUrl, `/v1/marketplace/hotel/blocked-dates?from=${day(0)}&to=${day(500)}`, hotel)).response.status, 400);
});

test('blocked dates make a hotel unavailable for request matching', async (context) => {
  const { pool, baseUrl, city } = await startApp(context);
  const agency = await register(baseUrl, { role: 'agency' });
  const hotel = await register(baseUrl, { role: 'hotelier', property: city.id });
  for (let night = 0; night < 4; night += 1) {
    for (const roomType of ['Standard', 'Deluxe']) {
      await pool.query(
        `INSERT INTO hotel_room_inventory (id, organization_id, inventory_date, room_type, available_rooms, currency)
         VALUES ($1, $2, $3, $4, 2, $5)`,
        [randomUUID(), hotel.organizationId, day(60 + night), roomType, config.defaultCurrency],
      );
    }
  }
  const preview = async () => (await api(baseUrl, '/v1/marketplace/requests/audience-preview', agency, { method: 'POST', body: {
    requirement_type: requirementTypes.find((type) => type.audience === 'hotelier').value, destinations: [{ destination_id: city.id }],
    group_type: groupTypes[0].value, adults: 2, children: 0, infants: 0, travel_start_date: day(60), travel_end_date: day(64), nights: 4, room_count: 2,
  } })).body.sellers;
  assert.equal(await preview(), 1);

  // Blocking one room type still leaves the other type available every night.
  const deluxe = await api(baseUrl, '/v1/marketplace/hotel/blocked-dates', hotel, { method: 'POST', body: { start_date: day(61), end_date: day(61), room_type: 'Deluxe' } });
  assert.equal(await preview(), 1);
  // Blocking both room types on one night removes the hotel.
  const standard = await api(baseUrl, '/v1/marketplace/hotel/blocked-dates', hotel, { method: 'POST', body: { start_date: day(61), end_date: day(61), room_type: 'standard' } });
  assert.equal(await preview(), 0);
  await api(baseUrl, `/v1/marketplace/hotel/blocked-dates/${deluxe.body.block.id}`, hotel, { method: 'DELETE' });
  await api(baseUrl, `/v1/marketplace/hotel/blocked-dates/${standard.body.block.id}`, hotel, { method: 'DELETE' });
  assert.equal(await preview(), 1);

  // A whole-property block on the checkout day does not matter; one on a stay night does, even without inventory.
  await api(baseUrl, '/v1/marketplace/hotel/blocked-dates', hotel, { method: 'POST', body: { start_date: day(64), end_date: day(70) } });
  assert.equal(await preview(), 1);
  await pool.query('DELETE FROM hotel_room_inventory WHERE organization_id = $1', [hotel.organizationId]);
  await api(baseUrl, '/v1/marketplace/hotel/blocked-dates', hotel, { method: 'POST', body: { start_date: day(55), end_date: day(60) } });
  assert.equal(await preview(), 0);
});
