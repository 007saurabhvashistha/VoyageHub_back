import assert from 'node:assert/strict';
import test from 'node:test';
import { createHotelRoomHold } from '../src/services/hotelRoomHolds.js';

const holdInput = {
  awardId: 'a1', organizationId: 'org-1', propertyId: 'p1', requestId: 'r1', offerId: 'o1',
  roomType: 'Deluxe', rooms: 1, startDate: '2027-03-10', endDate: '2027-03-12',
};

test('a room hold is refused when a stop-sell block covers a night of the stay', async () => {
  const queries = [];
  const client = {
    async query(sql, params) {
      queries.push({ sql, params });
      if (sql.includes('hotel_blocked_dates')) return { rowCount: 1, rows: [{ start_date: '2027-03-11', end_date: '2027-03-11' }] };
      throw new Error('availability must not be read once a block is found');
    },
  };
  const result = await createHotelRoomHold(client, holdInput);
  assert.deepEqual(result.error?.slice(0, 2), [409, 'HOTEL_DATES_BLOCKED']);
  assert.deepEqual(queries[0].params, ['org-1', 'Deluxe', '2027-03-10', '2027-03-12']);
});

test('without a block the hold goes on to check configured inventory', async () => {
  const client = {
    async query(sql) {
      if (sql.includes('hotel_blocked_dates')) return { rowCount: 0, rows: [] };
      if (sql.includes('FROM hotel_room_inventory')) return { rowCount: 0, rows: [] };
      throw new Error(`unexpected query: ${sql.slice(0, 60)}`);
    },
  };
  assert.deepEqual(await createHotelRoomHold(client, holdInput), { hold: null, reason: 'inventory_not_configured' });
});
