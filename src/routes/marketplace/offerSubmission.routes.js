import { randomUUID } from 'node:crypto';
import { getMaxOffersPerRequest, getSetting } from '../../services/platformSettings.js';
import { requireCapability } from '../../services/permissions.js';
import { audienceFor, capabilities } from '../../config/referenceData.js';
import { config } from '../../config/index.js';
import { offerSchemaFor, replaceLineItems, replaceOptions } from '../../services/offerInput.js';
import { parseWith } from '../../utils/validation.js';
import { fail, notify } from './shared.js';
import { listWindow, pageRows, windowedQuery } from '../../utils/pagination.js';
import { recordOrganizationEvent } from '../../services/organizationAudit.js';
import { offerLibrarySchema } from './schemas.js';
import { uuidPattern, parseTripVersion } from '../../services/marketplaceRequests.js';
import { offerDto, loadOfferParts } from '../../services/marketplaceOffers.js';
import { findStayBlock, offeredRoomTypes, stayBlockedError } from '../../services/hotelBlockedDates.js';
import { applyOfferBillingRules } from '../../services/billing/service.js';

// Seller decline, offer submission and the offer library.
export function registerOfferSubmissionRoutes(router, { pool, writeLimiter }) {
  router.post('/requests/:requestId/decline', requireCapability(capabilities.offerWrite), async (request, response, next) => {
    if (!['dmc', 'hotelier'].includes(request.auth.business_type)) return fail(response, 403, 'ROLE_FORBIDDEN', 'Only matched sellers can decline a request.');
    const reason = typeof request.body?.reason === 'string' ? request.body.reason.trim() : '';
    if (reason.length < 5 || reason.length > 300) return fail(response, 400, 'VALIDATION_ERROR', 'Provide a decline reason between 5 and 300 characters.');
    try {
      const result = await pool.query(
        `UPDATE request_targets SET declined_at = NOW(), decline_reason = $3
         WHERE request_id = $1 AND seller_organization_id = $2 AND declined_at IS NULL
           AND EXISTS (SELECT 1 FROM marketplace_requests r WHERE r.id = request_targets.request_id AND r.status = 'open')
         RETURNING request_id`,
        [request.params.requestId, request.auth.organization_id, reason],
      );
      if (!result.rowCount) return fail(response, 404, 'REQUEST_NOT_AVAILABLE', 'This targeted request was not found.');
      return response.status(204).end();
    } catch (error) {
      return next(error);
    }
  });

  router.post('/requests/:requestId/offers', requireCapability(capabilities.offerWrite), async (request, response, next) => {
    const isDmc = request.auth.business_type === 'dmc';
    const isHotelier = request.auth.business_type === 'hotelier';
    if (!isDmc && !isHotelier) return fail(response, 403, 'ROLE_FORBIDDEN', 'Only DMCs and hoteliers can submit seller offers.');
    const offerKind = isDmc ? 'land_package' : 'hotel_room';
    const input = parseWith(offerSchemaFor(offerKind), request.body);
    if (input.error) return fail(response, 400, 'VALIDATION_ERROR', input.error);
    const offerInput = input.data;
    const acknowledgedTripVersion = parseTripVersion(request.body?.trip_version);
    if (acknowledgedTripVersion === undefined) return fail(response, 400, 'VALIDATION_ERROR', 'Trip version must be a positive whole number.');
    const requestedPropertyId = request.body?.hotel_property_id ?? null;
    if (requestedPropertyId != null && (typeof requestedPropertyId !== 'string' || !uuidPattern.test(requestedPropertyId))) return fail(response, 400, 'VALIDATION_ERROR', 'Choose one of your hotels for this offer.');

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const profile = await client.query('SELECT verification_status FROM seller_profiles WHERE organization_id = $1', [request.auth.organization_id]);
      if (profile.rows[0]?.verification_status !== 'approved') {
        await client.query('ROLLBACK');
        return fail(response, 403, 'SELLER_NOT_VERIFIED', 'Your seller profile must be verified before submitting offers.');
      }
      const target = await client.query(
        `SELECT r.id, r.agency_organization_id, r.request_code, r.destination, r.services, r.response_deadline,
                r.adults, r.children, r.nights, r.room_count, r.trip_version, r.requirement_type,
                r.travel_start_date::text AS stay_start_date, r.travel_end_date::text AS stay_end_date,
                t.match_type, t.matching_property_ids
         FROM request_targets t JOIN marketplace_requests r ON r.id = t.request_id
         WHERE t.request_id = $1 AND t.seller_organization_id = $2 AND t.declined_at IS NULL AND r.status = 'open'
         FOR UPDATE OF r`,
        [request.params.requestId, request.auth.organization_id],
      );
      if (!target.rowCount || audienceFor(target.rows[0].requirement_type) !== request.auth.business_type) {
        await client.query('ROLLBACK');
        return fail(response, 404, 'REQUEST_NOT_AVAILABLE', 'This request is not available to your organization.');
      }
      if (acknowledgedTripVersion != null && acknowledgedTripVersion !== Number(target.rows[0].trip_version)) {
        await client.query('ROLLBACK');
        return fail(response, 409, 'TRIP_CHANGED', 'The agency changed the trip details. Review the latest details before sending your offer.');
      }
      if (new Date(target.rows[0].response_deadline) <= new Date()) {
        await client.query('ROLLBACK');
        return fail(response, 409, 'RESPONSE_DEADLINE_PASSED', 'The response deadline for this request has passed.');
      }
      let hotelPropertyId = null;
      if (isHotelier) {
        // Invited hotels may offer any approved property; matched hotels only the properties in the requested area.
        const eligibleProperties = await client.query(
          `SELECT id FROM hotel_properties WHERE organization_id = $1 AND active AND verification_status = 'approved'
             AND ($2::boolean OR id = ANY($3::uuid[])) ORDER BY created_at, id`,
          [request.auth.organization_id, target.rows[0].match_type === 'invited', target.rows[0].matching_property_ids],
        );
        const eligibleIds = eligibleProperties.rows.map((row) => row.id);
        hotelPropertyId = requestedPropertyId ?? (eligibleIds.length === 1 ? eligibleIds[0] : null);
        if (!hotelPropertyId || !eligibleIds.includes(hotelPropertyId)) {
          await client.query('ROLLBACK');
          return fail(response, 400, 'HOTEL_PROPERTY_REQUIRED', 'Choose which of your matching hotels this offer is for.');
        }
        const perOrganization = await getSetting(client, 'max_offers_per_hotel_org_per_request');
        const ownOffers = await client.query(
          "SELECT COUNT(*) AS total FROM offers WHERE request_id = $1 AND seller_organization_id = $2 AND status IN ('submitted', 'shortlisted', 'accepted')",
          [request.params.requestId, request.auth.organization_id],
        );
        if (Number(ownOffers.rows[0].total) >= perOrganization) {
          await client.query('ROLLBACK');
          return fail(response, 409, 'OFFER_ALREADY_SUBMITTED', `Your organization can send at most ${perOrganization} offer(s) for this request.`);
        }
        // A stop-sell block added after matching still applies: the hotel cannot quote nights it has blocked.
        const block = await findStayBlock(client, request.auth.organization_id, offeredRoomTypes(offerInput), target.rows[0].stay_start_date, target.rows[0].stay_end_date);
        if (block) {
          await client.query('ROLLBACK');
          return fail(response, ...stayBlockedError(block));
        }
      }
      const offerLimit = await getMaxOffersPerRequest(client);
      const activeOffers = await client.query(
        `SELECT COUNT(*) AS total FROM offers f JOIN seller_profiles p ON p.organization_id = f.seller_organization_id
         WHERE f.request_id = $1 AND p.verification_status = 'approved' AND f.status IN ('submitted', 'shortlisted', 'accepted')`,
        [request.params.requestId],
      );
      if (Number(activeOffers.rows[0].total) >= offerLimit) {
        await client.query('ROLLBACK');
        return fail(response, 409, 'OFFER_LIMIT_REACHED', `This request already has the maximum of ${offerLimit} offers.`);
      }
      const result = await client.query(
        `INSERT INTO offers (id, request_id, seller_organization_id, offer_kind, total_minor, rate_per_night_minor,
           room_type, currency, inclusions, exclusions, meal_plan, validity_until, cancellation_policy,
           free_cancellation_until, deposit_percent, balance_due_days_before_travel, payment_notes,
           room_count, taxes_included, availability_confirmed, confirmed_trip_version, hotel_category, option_label, hotel_property_id, itinerary)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25)
         RETURNING *`,
        [randomUUID(), request.params.requestId, request.auth.organization_id, offerKind,
          offerInput.total_minor ?? null, offerInput.rate_per_night_minor ?? null, offerInput.room_type ?? null,
          offerInput.currency, offerInput.inclusions, offerInput.exclusions, offerInput.meal_plan ?? null, offerInput.validity_until,
          offerInput.cancellation_policy, offerInput.free_cancellation_until, offerInput.deposit_percent,
          offerInput.balance_due_days_before_travel, offerInput.payment_notes, offerInput.room_count ?? null,
          offerInput.taxes_included ?? null, offerInput.availability_confirmed ?? null, target.rows[0].trip_version,
          offerInput.hotel_category ?? null, offerInput.option_label, hotelPropertyId, JSON.stringify(offerInput.itinerary ?? [])],
      );
      const offer = result.rows[0];
      await replaceLineItems(client, offer.id, offerInput.line_items ?? [], randomUUID);
      await replaceOptions(client, offer.id, offerInput.options, randomUUID);
      // Plan limits and per-offer credits; a no-op while the monetization switches are off.
      const billingRules = await applyOfferBillingRules(client, { organizationId: request.auth.organization_id, offerId: offer.id, actorUserId: request.auth.user_id });
      if (!billingRules.ok) {
        await client.query('ROLLBACK');
        return fail(response, billingRules.status, billingRules.code, billingRules.message);
      }
      const parts = await loadOfferParts(client, [offer.id]);
      await recordOrganizationEvent(client, { organizationId: request.auth.organization_id, actorUserId: request.auth.user_id, action: 'offer.submitted', details: { offerId: offer.id, requestId: request.params.requestId, requestCode: target.rows[0].request_code, offerKind } });
      await notify(client, target.rows[0].agency_organization_id, 'offer_submitted', 'New seller offer', `${target.rows[0].request_code} / ${request.auth.organization_name} / ${target.rows[0].destination}`, { requestId: request.params.requestId, requestCode: target.rows[0].request_code, offerId: offer.id });
      await client.query('COMMIT');
      return response.status(201).json({ offer: offerDto(offer, { ...parts(offer.id), request: target.rows[0] }) });
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      if (error.code === '23505') return fail(response, 409, 'OFFER_ALREADY_SUBMITTED', 'Your organization already has an active offer for this request (and hotel).');
      return next(error);
    } finally {
      client.release();
    }
  });

  router.get('/offer-library', async (request, response, next) => {
    if (request.auth.business_type !== 'dmc') return fail(response, 403, 'ROLE_FORBIDDEN', 'Only DMCs can access the offer library.');
    try {
      const window = listWindow(request.query);
      const result = await pool.query(...windowedQuery(
        'SELECT id, library_type, name, payload, created_at, updated_at FROM dmc_offer_library WHERE organization_id = $1 ORDER BY updated_at DESC, name, id',
        [request.auth.organization_id],
        window,
      ));
      return response.json({ items: pageRows(response, result.rows, window).map((row) => ({ id: row.id, type: row.library_type, name: row.name, payload: row.payload, createdAt: row.created_at, updatedAt: row.updated_at })) });
    } catch (error) {
      return next(error);
    }
  });

  router.post('/offer-library', requireCapability(capabilities.offerWrite), writeLimiter, async (request, response, next) => {
    if (request.auth.business_type !== 'dmc') return fail(response, 403, 'ROLE_FORBIDDEN', 'Only DMCs can save offer drafts and templates.');
    const input = parseWith(offerLibrarySchema, request.body);
    if (input.error) return fail(response, 400, 'VALIDATION_ERROR', input.error);
    try {
      const count = await pool.query('SELECT COUNT(*)::int AS total FROM dmc_offer_library WHERE organization_id = $1', [request.auth.organization_id]);
      if (count.rows[0].total >= config.marketplaceCaps.offerLibraryItems) {
        return fail(response, 409, 'OFFER_LIBRARY_LIMIT_REACHED', `Your organization can save up to ${config.marketplaceCaps.offerLibraryItems} offer drafts and templates. Delete one before saving another.`);
      }
      const result = await pool.query(
        `INSERT INTO dmc_offer_library (id, organization_id, library_type, name, payload)
         VALUES ($1, $2, $3, $4, $5) RETURNING id, library_type, name, payload, created_at, updated_at`,
        [randomUUID(), request.auth.organization_id, input.data.library_type, input.data.name, JSON.stringify(input.data.payload)],
      );
      const row = result.rows[0];
      return response.status(201).json({ item: { id: row.id, type: row.library_type, name: row.name, payload: row.payload, createdAt: row.created_at, updatedAt: row.updated_at } });
    } catch (error) {
      return next(error);
    }
  });

  router.delete('/offer-library/:itemId', requireCapability(capabilities.offerWrite), async (request, response, next) => {
    if (request.auth.business_type !== 'dmc') return fail(response, 403, 'ROLE_FORBIDDEN', 'Only DMCs can manage the offer library.');
    try {
      const result = await pool.query('DELETE FROM dmc_offer_library WHERE id = $1 AND organization_id = $2', [request.params.itemId, request.auth.organization_id]);
      if (!result.rowCount) return fail(response, 404, 'OFFER_LIBRARY_ITEM_NOT_FOUND', 'Saved offer was not found.');
      return response.status(204).end();
    } catch (error) {
      return next(error);
    }
  });
}
