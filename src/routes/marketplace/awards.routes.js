import { randomUUID } from 'node:crypto';
import { requireCapability } from '../../services/permissions.js';
import { config } from '../../config/index.js';
import { capabilities } from '../../config/referenceData.js';
import { containsContactDetails } from '../../utils/contactDetails.js';
import { parseWith } from '../../utils/validation.js';
import { loadOpenNegotiations } from '../../services/offerNegotiations.js';
import { createHotelRoomHold } from '../../services/hotelRoomHolds.js';
import { recordOrganizationEvent } from '../../services/organizationAudit.js';
import { organizationIsActive } from '../../services/organizationLifecycle.js';
import { fail, notify } from './shared.js';
import { listWindow, pageRows, windowedQuery } from '../../utils/pagination.js';
import { awardSchema, undoAwardSchema } from './schemas.js';
import { uuidPattern } from '../../services/marketplaceRequests.js';

// Seller offer list and award, undo award, award detail.
export function registerAwardRoutes(router, { pool }) {
  router.get('/offers', async (request, response, next) => {
    // Optional ?limit=&offset= (default 500, max 1000); X-Next-Offset is set when more offers exist.
    const window = listWindow(request.query);
    try {
      if (request.auth.business_type === 'agency') {
        const agencyOffers = await pool.query(...windowedQuery(
            `SELECT f.id, f.request_id, r.request_code, r.destination, f.offer_kind, f.total_minor,
              f.rate_per_night_minor, f.room_type, f.meal_plan, f.currency, f.inclusions,
              f.exclusions, f.validity_until, f.status, f.created_at,
              (f.confirmed_trip_version < r.trip_version) AS needs_reconfirmation,
                  seller.name AS seller_name
           FROM marketplace_requests r
           JOIN offers f ON f.request_id = r.id
           JOIN organizations seller ON seller.id = f.seller_organization_id
           JOIN seller_profiles profile ON profile.organization_id = seller.id
           WHERE r.agency_organization_id = $1 AND profile.verification_status = 'approved'
             AND f.status IN ('submitted', 'shortlisted', 'accepted')
           ORDER BY f.created_at DESC, f.id DESC`,
          [request.auth.organization_id],
          window,
        ));
        return response.json({ offers: pageRows(response, agencyOffers.rows, window).map((offer) => ({ id: offer.id, requestId: offer.request_id, requestCode: offer.request_code, destination: offer.destination, sellerName: offer.seller_name, kind: offer.offer_kind, totalMinor: offer.total_minor, ratePerNightMinor: offer.rate_per_night_minor, roomType: offer.room_type, mealPlan: offer.meal_plan, currency: offer.currency, inclusions: offer.inclusions, exclusions: offer.exclusions, validityUntil: offer.validity_until, status: offer.status, createdAt: offer.created_at, needsReconfirmation: offer.needs_reconfirmation })) });
      }
      if (request.auth.business_type === 'hotelier') {
        const hotelOffers = await pool.query(...windowedQuery(
          `SELECT f.id, f.request_id, r.request_code, r.destination, f.rate_per_night_minor,
                  f.room_type, f.meal_plan, f.currency, f.validity_until, f.status, f.outcome_reason, f.created_at,
                  (f.status IN ('submitted', 'shortlisted') AND f.confirmed_trip_version < r.trip_version) AS needs_reconfirmation
           FROM offers f JOIN marketplace_requests r ON r.id = f.request_id
           WHERE f.seller_organization_id = $1 ORDER BY f.created_at DESC, f.id DESC`,
          [request.auth.organization_id],
          window,
        ));
        const hotelRows = pageRows(response, hotelOffers.rows, window);
        const hotelNegotiations = await loadOpenNegotiations(pool, hotelRows.map((offer) => offer.id));
        return response.json({ offers: hotelRows.map((offer) => ({ id: offer.id, requestId: offer.request_id, requestCode: offer.request_code, destination: offer.destination, kind: 'hotel_room', ratePerNightMinor: offer.rate_per_night_minor, roomType: offer.room_type, mealPlan: offer.meal_plan, currency: offer.currency, validityUntil: offer.validity_until, status: offer.status, outcomeReason: offer.outcome_reason, createdAt: offer.created_at, needsReconfirmation: offer.needs_reconfirmation, openNegotiation: hotelNegotiations.get(offer.id) ?? null })) });
      }
      if (request.auth.business_type !== 'dmc') return fail(response, 403, 'ROLE_FORBIDDEN', 'This offer inbox is for sellers.');
      const result = await pool.query(...windowedQuery(
        `SELECT f.id, f.request_id, r.request_code, r.destination, f.total_minor, f.currency,
                f.inclusions, f.exclusions, f.validity_until, f.status, f.outcome_reason, f.created_at,
                (f.status IN ('submitted', 'shortlisted') AND f.confirmed_trip_version < r.trip_version) AS needs_reconfirmation,
                 1 + (SELECT COUNT(*) FROM offers lower_offer WHERE lower_offer.request_id = f.request_id
                   AND lower_offer.offer_kind = 'land_package'
                     AND lower_offer.currency = f.currency AND lower_offer.total_minor < f.total_minor
                     AND lower_offer.status IN ('submitted', 'shortlisted', 'accepted')) AS seller_rank,
                 (SELECT COUNT(*) FROM offers comparable WHERE comparable.request_id = f.request_id
                   AND comparable.offer_kind = 'land_package'
                     AND comparable.currency = f.currency AND comparable.status IN ('submitted', 'shortlisted', 'accepted')) AS eligible_count
         FROM offers f JOIN marketplace_requests r ON r.id = f.request_id
         WHERE f.seller_organization_id = $1 AND f.offer_kind = 'land_package' ORDER BY f.created_at DESC, f.id DESC`,
        [request.auth.organization_id],
        window,
      ));
      const rows = pageRows(response, result.rows, window);
      const negotiations = await loadOpenNegotiations(pool, rows.map((offer) => offer.id));
      return response.json({ offers: rows.map((offer) => ({ id: offer.id, requestId: offer.request_id, requestCode: offer.request_code, destination: offer.destination, totalMinor: offer.total_minor, currency: offer.currency, inclusions: offer.inclusions, exclusions: offer.exclusions, validityUntil: offer.validity_until, status: offer.status, outcomeReason: offer.outcome_reason, createdAt: offer.created_at, rank: Number(offer.seller_rank), eligibleCount: Number(offer.eligible_count), needsReconfirmation: offer.needs_reconfirmation, openNegotiation: negotiations.get(offer.id) ?? null })) });
    } catch (error) {
      return next(error);
    }
  });

  router.post('/requests/:requestId/award', requireCapability(capabilities.requestAward), async (request, response, next) => {
    if (request.auth.business_type !== 'agency') return fail(response, 403, 'ROLE_FORBIDDEN', 'Only the requesting agency can award an offer.');
    const input = parseWith(awardSchema, request.body ?? {});
    if (input.error) return fail(response, 400, 'VALIDATION_ERROR', input.error);
    const { selections, notSelectedReason } = input.data;
    if (containsContactDetails(notSelectedReason)) return fail(response, 400, 'CONTACT_DETAILS_NOT_ALLOWED', 'Remove contact details and external links from the not-selected reason.');
    const requestId = request.params.requestId;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const reject = async (status, code, message) => {
        await client.query('ROLLBACK');
        return fail(response, status, code, message);
      };
      const requestRow = await client.query("SELECT id, request_code, destination FROM marketplace_requests WHERE id = $1 AND agency_organization_id = $2 AND status IN ('open', 'closed') FOR UPDATE", [requestId, request.auth.organization_id]);
      if (!requestRow.rowCount) return reject(404, 'REQUEST_NOT_AVAILABLE', 'This open or closed request was not found.');
      const winners = [];
      for (const selection of selections) {
        const selected = await client.query(
            `SELECT f.id, f.seller_organization_id, f.confirmed_trip_version, f.option_label, f.offer_kind, f.validity_until,
              f.hotel_property_id, f.room_type, f.room_count, r.trip_version, r.travel_start_date::text AS travel_start_date,
              r.travel_end_date::text AS travel_end_date, r.room_count AS request_room_count
           FROM offers f JOIN seller_profiles p ON p.organization_id = f.seller_organization_id
           JOIN marketplace_requests r ON r.id = f.request_id
           WHERE f.id = $1 AND f.request_id = $2 AND f.status IN ('submitted', 'shortlisted') AND p.verification_status = 'approved'
           FOR UPDATE OF f`,
          [selection.offer_id, requestId],
        );
        const offer = selected.rows[0];
        if (!offer) return reject(404, 'OFFER_NOT_AVAILABLE', 'The selected offer is not available for this request.');
        if (offer.confirmed_trip_version < offer.trip_version) return reject(409, 'OFFER_NEEDS_RECONFIRMATION', 'This offer was priced for earlier trip details. Wait for the seller to re-confirm it.');
        if (new Date(offer.validity_until) <= new Date()) return reject(409, 'OFFER_EXPIRED', 'This offer is no longer valid. Ask the seller to revise it with a new validity date.');
        if (winners.some((winner) => winner.offer.seller_organization_id === offer.seller_organization_id)) return reject(409, 'ONE_AWARD_PER_SELLER', 'Award at most one offer per seller on a request.');
        const option = selection.offer_option_id ? await client.query('SELECT label, room_type FROM offer_options WHERE id = $1 AND offer_id = $2', [selection.offer_option_id, offer.id]) : null;
        if (option && !option.rowCount) return reject(404, 'OPTION_NOT_AVAILABLE', 'This option is no longer part of the offer. Reload the offers and choose again.');
        winners.push({ id: randomUUID(), offer, optionId: selection.offer_option_id, option: option?.rows[0] ?? null, optionLabel: option ? option.rows[0].label : offer.option_label ?? null });
      }
      for (const winner of winners) {
        await client.query(
          'INSERT INTO awards (id, request_id, offer_id, offer_option_id, agency_organization_id, seller_organization_id) VALUES ($1, $2, $3, $4, $5, $6)',
          [winner.id, requestId, winner.offer.id, winner.optionId, request.auth.organization_id, winner.offer.seller_organization_id],
        );
        if (winner.offer.offer_kind === 'hotel_room') {
          const hold = await createHotelRoomHold(client, {
            awardId: winner.id,
            organizationId: winner.offer.seller_organization_id,
            propertyId: winner.offer.hotel_property_id,
            requestId,
            offerId: winner.offer.id,
            roomType: winner.option?.room_type ?? winner.offer.room_type,
            rooms: Number(winner.offer.room_count ?? winner.offer.request_room_count ?? 1),
            startDate: winner.offer.travel_start_date,
            endDate: winner.offer.travel_end_date,
          });
          if (hold.error) return reject(...hold.error);
          winner.roomHold = hold.hold;
        }
      }
      await client.query("UPDATE marketplace_requests SET status = 'awarded', updated_at = NOW() WHERE id = $1", [requestId]);
      await client.query("UPDATE offer_negotiations SET status = 'closed', responded_at = NOW() WHERE status = 'open' AND offer_id IN (SELECT id FROM offers WHERE request_id = $1)", [requestId]);
      const winningIds = winners.map((winner) => winner.offer.id);
      const outcomes = await client.query(
        `UPDATE offers SET status = CASE WHEN id = ANY($2::uuid[]) THEN 'accepted' ELSE 'rejected' END,
           outcome_reason = CASE WHEN id = ANY($2::uuid[]) THEN NULL ELSE $3::varchar END, updated_at = NOW()
         WHERE request_id = $1 AND status IN ('submitted', 'shortlisted') RETURNING id, seller_organization_id, status`,
        [requestId, winningIds, notSelectedReason],
      );
      const { request_code: requestCode, destination } = requestRow.rows[0];
      const summary = `${requestCode} / ${destination}`;
      const split = winners.length > 1 ? ' / Shared award: you supply part of this trip' : '';
      for (const outcome of outcomes.rows) {
        const winner = winners.find((item) => item.offer.id === outcome.id);
        if (winner) {
          await notify(client, outcome.seller_organization_id, 'offer_awarded', 'Your offer was awarded', `${summary}${winner.optionLabel ? ` / Option: ${winner.optionLabel}` : ''}${split}`, { requestId, requestCode, awardId: winner.id, offerId: winner.offer.id, offerOptionId: winner.optionId });
        } else {
          await notify(client, outcome.seller_organization_id, 'offer_not_selected', 'Offer not selected', notSelectedReason ? `${summary} / Reason: ${notSelectedReason}` : summary, { requestId, requestCode, awardId: null, offerId: null, offerOptionId: null });
        }
      }
      await recordOrganizationEvent(client, {
        organizationId: request.auth.organization_id,
        actorUserId: request.auth.user_id,
        action: 'request.awarded',
        details: { requestId, requestCode, awards: winners.map((winner) => ({ awardId: winner.id, offerId: winner.offer.id, offerOptionId: winner.optionId, sellerOrganizationId: winner.offer.seller_organization_id })), notSelectedOffers: outcomes.rows.length - winners.length },
      });
      await client.query('COMMIT');
      const awards = winners.map((winner) => ({ id: winner.id, requestId, offerId: winner.offer.id, offerOptionId: winner.optionId, optionLabel: winner.optionLabel, sellerOrganizationId: winner.offer.seller_organization_id, status: 'awarded', roomHoldExpiresAt: winner.roomHold?.expires_at ?? null }));
      return response.status(201).json({ award: awards[0], awards, undoUntil: new Date(Date.now() + config.awards.undoWindowMs).toISOString() });
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      return next(error);
    } finally {
      client.release();
    }
  });

  // Reverses the whole award decision while no booking step has started; offers become active again.
  router.post('/requests/:requestId/award/undo', requireCapability(capabilities.requestAward), async (request, response, next) => {
    if (request.auth.business_type !== 'agency') return fail(response, 403, 'ROLE_FORBIDDEN', 'Only the requesting agency can undo its award.');
    const input = parseWith(undoAwardSchema, request.body ?? {});
    if (input.error) return fail(response, 400, 'VALIDATION_ERROR', input.error);
    const requestId = request.params.requestId;
    if (!uuidPattern.test(requestId)) return fail(response, 404, 'REQUEST_NOT_AWARDED', 'This awarded request was not found.');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const reject = async (status, code, message) => {
        await client.query('ROLLBACK');
        return fail(response, status, code, message);
      };
      const requestRow = await client.query(
        "SELECT id, request_code, destination, closed_at, response_deadline FROM marketplace_requests WHERE id = $1 AND agency_organization_id = $2 AND status = 'awarded' FOR UPDATE",
        [requestId, request.auth.organization_id],
      );
      if (!requestRow.rowCount) return reject(404, 'REQUEST_NOT_AWARDED', 'This awarded request was not found.');
      const awards = await client.query('SELECT * FROM awards WHERE request_id = $1 ORDER BY created_at FOR UPDATE', [requestId]);
      if (awards.rows.some((award) => award.status !== 'awarded')) return reject(409, 'AWARD_IN_PROGRESS', 'A booking was already confirmed for this award, so it can no longer be undone.');
      const awardedAt = new Date(awards.rows[0].created_at);
      if (Date.now() - awardedAt.getTime() > config.awards.undoWindowMs) return reject(409, 'UNDO_WINDOW_PASSED', `Awards can only be undone within ${config.awards.undoWindowMs / 60000} minutes.`);

      await client.query(
        'INSERT INTO award_reversals (id, request_id, agency_organization_id, undone_by_user_id, reason, awards, awarded_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
        [randomUUID(), requestId, request.auth.organization_id, request.auth.user_id, input.data.reason, JSON.stringify(awards.rows), awardedAt],
      );
      await client.query('DELETE FROM awards WHERE request_id = $1', [requestId]);
      const { closed_at: closedAt, response_deadline: deadline, request_code: requestCode, destination } = requestRow.rows[0];
      const reopened = !closedAt && new Date(deadline) > new Date();
      await client.query(
        "UPDATE marketplace_requests SET status = CASE WHEN $2 THEN 'open' ELSE 'closed' END, closed_at = CASE WHEN $2 THEN NULL ELSE COALESCE(closed_at, NOW()) END, updated_at = NOW() WHERE id = $1",
        [requestId, reopened],
      );
      // Sellers suspended or closing since the award would have had these offers withdrawn; keep them out of the reopened decision.
      await client.query(
        `UPDATE offers f SET status = 'withdrawn', updated_at = NOW() FROM organizations seller
         WHERE f.request_id = $1 AND f.status IN ('accepted', 'rejected') AND seller.id = f.seller_organization_id AND NOT (${organizationIsActive('seller')})`,
        [requestId],
      );
      const restored = await client.query(
        "UPDATE offers SET status = 'submitted', outcome_reason = NULL, updated_at = NOW() WHERE request_id = $1 AND status IN ('accepted', 'rejected') RETURNING seller_organization_id",
        [requestId],
      );
      for (const offer of restored.rows) {
        await notify(client, offer.seller_organization_id, 'award_undone', 'Agency reopened its decision', `${requestCode} / ${destination} / The award was undone and your offer is active again.${input.data.reason ? ` Reason: ${input.data.reason}` : ''}`, { requestId, requestCode });
      }
      await recordOrganizationEvent(client, {
        organizationId: request.auth.organization_id,
        actorUserId: request.auth.user_id,
        action: 'request.award_undone',
        details: { requestId, requestCode, awardIds: awards.rows.map((award) => award.id), status: reopened ? 'open' : 'closed', restoredOffers: restored.rowCount },
      });
      await client.query('COMMIT');
      return response.json({ requestId, status: reopened ? 'open' : 'closed', restoredOffers: restored.rowCount });
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      return next(error);
    } finally {
      client.release();
    }
  });

  router.get('/awards/:awardId', async (request, response, next) => {
    try {
      const result = await pool.query(
        `SELECT a.id, a.request_id, r.request_code, r.destination, a.offer_id, a.offer_option_id, a.status,
                COALESCE(opt.label, f.option_label) AS option_label,
                a.created_at, a.booking_confirmed_at, a.agency_organization_id,
                a.seller_organization_id, o.name AS seller_name,
                (g.award_id IS NOT NULL AND g.revoked_at IS NULL AND g.purged_at IS NULL) AS guest_details_released
         FROM awards a JOIN marketplace_requests r ON r.id = a.request_id
         JOIN offers f ON f.id = a.offer_id
         LEFT JOIN offer_options opt ON opt.id = a.offer_option_id
         JOIN organizations o ON o.id = a.seller_organization_id
         LEFT JOIN booking_guest_details g ON g.award_id = a.id WHERE a.id = $1`,
        [request.params.awardId],
      );
      const award = result.rows[0];
      if (!award || (award.agency_organization_id !== request.auth.organization_id && award.seller_organization_id !== request.auth.organization_id)) return fail(response, 404, 'AWARD_NOT_FOUND', 'Award was not found.');
      return response.json({ award: { id: award.id, requestId: award.request_id, requestCode: award.request_code, destination: award.destination, offerId: award.offer_id, offerOptionId: award.offer_option_id ?? null, optionLabel: award.option_label ?? null, sellerName: award.seller_name, status: award.status, createdAt: award.created_at, bookingConfirmedAt: award.booking_confirmed_at, guestDetailsReleased: Boolean(award.guest_details_released) } });
    } catch (error) {
      return next(error);
    }
  });
}
