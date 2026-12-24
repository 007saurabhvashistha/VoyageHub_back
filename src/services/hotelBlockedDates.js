import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { validDate, dateText } from './marketplaceRequests.js';

// Stop-sell ranges ("blocked dates") for hotel organizations. A block with no room type closes every room type.
export const maxBlockSpanDays = 366;
export const maxBlockWindowDays = 400;
const dayMs = 86400000;

export const todayIso = (now = new Date()) => now.toISOString().slice(0, 10);
export const addDays = (date, days) => new Date(Date.parse(`${date}T00:00:00Z`) + days * dayMs).toISOString().slice(0, 10);
export const daysBetween = (from, to) => (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / dayMs;

const isoDate = z.string().refine(validDate, 'Use a valid date in YYYY-MM-DD format.');

export const blockedDateSchema = z.object({
  start_date: isoDate,
  end_date: isoDate,
  room_type: z.string().trim().max(120, 'Room type must be 120 characters or fewer.').nullish()
    .transform((value) => value ? value : null)
    .refine((value) => value == null || value.length >= 2, 'Room type must be at least 2 characters.'),
  reason: z.string().trim().max(200, 'Reason must be 200 characters or fewer.').nullish()
    .transform((value) => value ? value : null),
}).strict()
  .refine((input) => input.end_date >= input.start_date, { message: 'End date must be on or after the start date.' })
  .refine((input) => daysBetween(input.start_date, input.end_date) < maxBlockSpanDays, { message: `A block can cover at most ${maxBlockSpanDays} days.` });

export function blockResponse(row) {
  return {
    id: row.id,
    roomType: row.room_type,
    startDate: dateText(row.start_date),
    endDate: dateText(row.end_date),
    reason: row.reason,
    createdBy: row.created_by,
    createdAt: row.created_at,
  };
}

export async function listBlockedDates(db, organizationId, from, to) {
  const result = await db.query(
    `SELECT id, room_type, start_date, end_date, reason, created_by, created_at
     FROM hotel_blocked_dates
     WHERE organization_id = $1 AND end_date >= $2 AND start_date <= $3
     ORDER BY start_date, end_date, id`,
    [organizationId, from, to],
  );
  return result.rows.map(blockResponse);
}

export async function createBlockedDate(db, { organizationId, userId, startDate, endDate, roomType, reason }) {
  const result = await db.query(
    `INSERT INTO hotel_blocked_dates (id, organization_id, room_type, start_date, end_date, reason, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING id, room_type, start_date, end_date, reason, created_by, created_at`,
    [randomUUID(), organizationId, roomType, startDate, endDate, reason, userId],
  );
  return blockResponse(result.rows[0]);
}

export async function deleteBlockedDate(db, organizationId, blockId) {
  const result = await db.query('DELETE FROM hotel_blocked_dates WHERE id = $1 AND organization_id = $2', [blockId, organizationId]);
  return result.rowCount > 0;
}

/** True when a block covers the given date for the given room type (a block without a room type covers every type). */
export function blockCovers(block, date, roomType) {
  return block.startDate <= date && date <= block.endDate
    && (block.roomType == null || block.roomType.toLowerCase() === String(roomType ?? '').trim().toLowerCase());
}

/** Marks inventory rows covered by a block as blocked with zero available rooms, keeping the configured count. */
export function applyBlocksToInventory(inventory, blocks) {
  return inventory.map((row) => {
    const block = blocks.find((candidate) => blockCovers(candidate, row.date, row.roomType));
    return block
      ? { ...row, configuredRooms: row.availableRooms, availableRooms: 0, blocked: true, blockId: block.id }
      : { ...row, configuredRooms: row.availableRooms, blocked: false, blockId: null };
  });
}
