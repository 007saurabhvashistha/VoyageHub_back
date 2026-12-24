import { requireCapability } from '../../services/permissions.js';
import { capabilities } from '../../config/referenceData.js';
import { parseWith } from '../../utils/validation.js';
import { uuidPattern, validDate } from '../../services/marketplaceRequests.js';
import {
  addDays, blockedDateSchema, createBlockedDate, daysBetween, deleteBlockedDate, listBlockedDates, maxBlockWindowDays, todayIso,
} from '../../services/hotelBlockedDates.js';
import { fail } from './shared.js';

// Hotel stop-sell ranges ("Block dates"). Reads: any member of the hotelier organization.
// Writes: the same capability as room inventory writes (profile.manage).
export function registerHotelBlockedDateRoutes(router, { pool }) {
  const hotelierOnly = (request, response, next) => request.auth.business_type === 'hotelier'
    ? next()
    : fail(response, 403, 'ROLE_FORBIDDEN', 'Only hotelier accounts can manage blocked dates.');

  router.get('/hotel/blocked-dates', hotelierOnly, async (request, response, next) => {
    const from = request.query.from ?? todayIso();
    const to = request.query.to ?? addDays(from, 365);
    if (!validDate(from) || !validDate(to) || to < from || daysBetween(from, to) > maxBlockWindowDays) {
      return fail(response, 400, 'VALIDATION_ERROR', `Choose a date window of up to ${maxBlockWindowDays} days.`);
    }
    try {
      return response.json({ blocks: await listBlockedDates(pool, request.auth.organization_id, from, to) });
    } catch (error) {
      return next(error);
    }
  });

  router.post('/hotel/blocked-dates', hotelierOnly, requireCapability(capabilities.profileManage), async (request, response, next) => {
    const input = parseWith(blockedDateSchema, request.body);
    if (input.error) return fail(response, 400, 'VALIDATION_ERROR', input.error);
    if (input.data.end_date < todayIso()) return fail(response, 400, 'VALIDATION_ERROR', 'Blocked dates cannot end in the past.');
    try {
      const block = await createBlockedDate(pool, {
        organizationId: request.auth.organization_id,
        userId: request.auth.user_id,
        startDate: input.data.start_date,
        endDate: input.data.end_date,
        roomType: input.data.room_type,
        reason: input.data.reason,
      });
      return response.status(201).json({ block });
    } catch (error) {
      return next(error);
    }
  });

  router.delete('/hotel/blocked-dates/:blockId', hotelierOnly, requireCapability(capabilities.profileManage), async (request, response, next) => {
    if (!uuidPattern.test(request.params.blockId)) return fail(response, 404, 'BLOCK_NOT_FOUND', 'Blocked date range was not found.');
    try {
      const deleted = await deleteBlockedDate(pool, request.auth.organization_id, request.params.blockId);
      if (!deleted) return fail(response, 404, 'BLOCK_NOT_FOUND', 'Blocked date range was not found.');
      return response.status(204).end();
    } catch (error) {
      return next(error);
    }
  });
}
