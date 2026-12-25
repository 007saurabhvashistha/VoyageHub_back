import { randomUUID } from 'node:crypto';
import { requireCapability } from '../../services/permissions.js';
import { config } from '../../config/index.js';
import { capabilities } from '../../config/referenceData.js';
import { offerSchemaFor, replaceLineItems, replaceOptions } from '../../services/offerInput.js';
import { parseWith } from '../../utils/validation.js';
import { convertMinorUnits, loadComparisonRates } from '../../services/comparisonRates.js';
import { fail, notify } from './shared.js';
import { recordOrganizationEvent } from '../../services/organizationAudit.js';
import { aviatCrmExportSchema } from './schemas.js';
import { uuidPattern, parseTripVersion, dateText } from '../../services/marketplaceRequests.js';
import { offerDto, loadOfferParts, recordOfferRevision, requestFactsOf } from '../../services/marketplaceOffers.js';
import { findStayBlock, offeredRoomTypes, stayBlockedError } from '../../services/hotelBlockedDates.js';

// Offer comparison, shortlist, detail, CRM export, revisions, edits and reconfirmation.
export function registerOfferRoutes(router, { pool, comparisonRateFetch, crmItineraryCreate }) {
  router.get('/requests/:requestId/offers', async (request, response, next) => {
    if (request.auth.business_type !== 'agency') return fail(response, 403, 'ROLE_FORBIDDEN', 'Only the requesting agency can compare offers.');
    const matchFilter = typeof request.query.match_type === 'string' ? request.query.match_type : null;
    try {
      const ownedRequest = await pool.query('SELECT id, request_code, destination, travel_start_date, travel_end_date, travel_month, adults, children, nights, room_count, trip_version, published_at FROM marketplace_requests WHERE id = $1 AND agency_organization_id = $2', [request.params.requestId, request.auth.organization_id]);
      if (!ownedRequest.rowCount) return fail(response, 404, 'REQUEST_NOT_FOUND', 'Request was not found.');
      const result = await pool.query(
        `SELECT f.*, seller.name AS seller_name, target.match_type, property.name AS hotel_property_name
         FROM offers f JOIN organizations seller ON seller.id = f.seller_organization_id
         JOIN seller_profiles profile ON profile.organization_id = seller.id
         LEFT JOIN request_targets target ON target.request_id = f.request_id AND target.seller_organization_id = f.seller_organization_id
         LEFT JOIN hotel_properties property ON property.id = f.hotel_property_id
         WHERE f.request_id = $1 AND profile.verification_status = 'approved'
           AND f.status IN ('submitted', 'shortlisted', 'accepted')
           AND ($2::text IS NULL OR target.match_type = $2)
         ORDER BY f.created_at ASC`,
        [request.params.requestId, matchFilter],
      );
      const sellerOrgIds = [...new Set(result.rows.map((row) => row.seller_organization_id))];
      const [reviewsResult, parts, rates] = await Promise.all([sellerOrgIds.length ? pool.query(
        `SELECT reviewee_organization_id, AVG(rating)::numeric(3, 2) AS rating_avg, COUNT(*)::int AS rating_cnt
         FROM organization_reviews
         WHERE reviewee_organization_id = ANY($1::uuid[])
         GROUP BY reviewee_organization_id`,
        [sellerOrgIds],
      ) : { rows: [] },
      loadOfferParts(pool, result.rows.map((row) => row.id)),
      loadComparisonRates(pool, result.rows.map((offer) => offer.currency), { quoteCurrency: config.defaultCurrency, fetchImpl: comparisonRateFetch }),
      ]);
      const ratingStats = new Map(reviewsResult.rows.map((row) => [row.reviewee_organization_id, { average: Number(row.rating_avg), count: Number(row.rating_cnt) }]));

      const comparisonCurrency = config.defaultCurrency;
      const offers = result.rows.map((offer) => {
        const dto = offerDto(offer, { ...parts(offer.id), request: ownedRequest.rows[0], sellerName: offer.seller_name });
        const exchangeRate = rates.get(offer.currency);
        const comparisonTotalMinor = exchangeRate ? convertMinorUnits(dto.estimatedTotalMinor, exchangeRate.rate, offer.currency, comparisonCurrency) : null;
        const comparisonPerTravellerMinor = comparisonTotalMinor != null && dto.travellers > 0 ? Math.round(comparisonTotalMinor / dto.travellers) : null;
        const options = dto.options.map((option) => {
          const total = exchangeRate ? convertMinorUnits(option.estimatedTotalMinor, exchangeRate.rate, offer.currency, comparisonCurrency) : null;
          return { ...option, comparisonTotalMinor: total, comparisonPerTravellerMinor: total != null && option.travellers > 0 ? Math.round(total / option.travellers) : null };
        });
        const rating = ratingStats.get(offer.seller_organization_id);
        return {
          ...dto,
          requestCode: ownedRequest.rows[0].request_code,
          destination: ownedRequest.rows[0].destination,
          options,
          comparisonTotalMinor,
          comparisonPerTravellerMinor,
          comparisonCurrency,
          exchangeRate,
          sellerRatingAverage: rating ? rating.average : null,
          sellerRatingCount: rating ? rating.count : 0,
          comparisonLabels: [],
        };
      });
      // Rank on converted totals when every offer has a rate; offers quoted in one currency need no
      // conversion, so they still get a "lowest" label when the rate provider is unavailable.
      const allConverted = offers.length > 0 && offers.every((offer) => offer.comparisonTotalMinor != null);
      const singleCurrency = offers.length > 0 && offers.every((offer) => offer.currency === offers[0].currency && offer.estimatedTotalMinor != null);
      const priceOf = allConverted ? (offer) => offer.comparisonTotalMinor : singleCurrency ? (offer) => offer.estimatedTotalMinor : null;
      if (priceOf) {
        const lowest = Math.min(...offers.map(priceOf));
        for (const offer of offers) if (priceOf(offer) === lowest) offer.comparisonLabels.push('lowest');
      }
      const ratedOffers = offers.filter((offer) => offer.sellerRatingAverage != null && offer.sellerRatingCount >= 1 && offer.sellerRatingAverage >= 4.0);
      if (ratedOffers.length) {
        const highestRating = Math.max(...ratedOffers.map((offer) => offer.sellerRatingAverage));
        for (const offer of offers) {
          if (offer.sellerRatingAverage != null && offer.sellerRatingAverage === highestRating && offer.sellerRatingCount >= 1) {
            offer.comparisonLabels.push('best_rated');
          }
        }
      }
      const hasInclusionData = offers.some((offer) => offer.inclusions.length || offer.exclusions.length);
      if (hasInclusionData) {
        const mostInclusions = Math.max(...offers.map((offer) => offer.inclusions.length));
        const fewestExclusions = Math.min(...offers.filter((offer) => offer.inclusions.length === mostInclusions).map((offer) => offer.exclusions.length));
        for (const offer of offers) {
          if (offer.inclusions.length === mostInclusions && offer.exclusions.length === fewestExclusions) offer.comparisonLabels.push('most_inclusive');
        }
      }
      return response.json({ offers, comparisonCurrency });
    } catch (error) {
      return next(error);
    }
  });

  router.post('/offers/:offerId/shortlist', requireCapability(capabilities.requestWrite), async (request, response, next) => {
    if (request.auth.business_type !== 'agency') return fail(response, 403, 'ROLE_FORBIDDEN', 'Only the requesting agency can shortlist an offer.');
    if (!uuidPattern.test(request.params.offerId)) return fail(response, 404, 'OFFER_NOT_FOUND', 'Offer was not found.');
    if (typeof request.body?.shortlisted !== 'boolean') return fail(response, 400, 'VALIDATION_ERROR', 'Choose whether this offer is shortlisted.');
    try {
      const result = await pool.query(
        `UPDATE offers f SET status = $3, updated_at = NOW()
         FROM marketplace_requests r
         WHERE f.id = $1 AND f.request_id = r.id AND r.agency_organization_id = $2
           AND r.status IN ('open', 'closed') AND f.status IN ('submitted', 'shortlisted')
           AND (f.status = CASE WHEN $3 = 'shortlisted' THEN 'submitted' ELSE 'shortlisted' END
             OR f.status = $3)
         RETURNING f.id, f.status`,
        [request.params.offerId, request.auth.organization_id, request.body.shortlisted ? 'shortlisted' : 'submitted'],
      );
      if (!result.rowCount) return fail(response, 404, 'OFFER_NOT_AVAILABLE', 'This active offer is not available to shortlist.');
      return response.json({ offerId: result.rows[0].id, status: result.rows[0].status, shortlisted: result.rows[0].status === 'shortlisted' });
    } catch (error) {
      return next(error);
    }
  });

  router.get('/offers/:offerId', async (request, response, next) => {
    try {
      const result = await pool.query(
        `SELECT f.*, r.agency_organization_id, r.request_code, r.destination, r.travel_start_date, r.travel_end_date, r.travel_month, r.adults, r.children, r.nights,
                r.room_count AS request_room_count, r.trip_version, seller.name AS seller_name, property.name AS hotel_property_name
         FROM offers f JOIN marketplace_requests r ON r.id = f.request_id
         JOIN organizations seller ON seller.id = f.seller_organization_id
         LEFT JOIN hotel_properties property ON property.id = f.hotel_property_id
         WHERE f.id = $1`,
        [request.params.offerId],
      );
      const offer = result.rows[0];
      if (!offer) return fail(response, 404, 'OFFER_NOT_FOUND', 'Offer was not found.');
      const isOwnSellerOffer = offer.seller_organization_id === request.auth.organization_id;
      const isRequestingAgency = offer.agency_organization_id === request.auth.organization_id && request.auth.business_type === 'agency';
      if (!isOwnSellerOffer && !isRequestingAgency) return fail(response, 404, 'OFFER_NOT_FOUND', 'Offer was not found.');
      const parts = await loadOfferParts(pool, [offer.id]);
      const requestFacts = { adults: offer.adults, children: offer.children, nights: offer.nights, room_count: offer.request_room_count, trip_version: offer.trip_version };
      return response.json({ offer: { ...offerDto(offer, { ...parts(offer.id), request: requestFacts, sellerName: isRequestingAgency ? offer.seller_name : undefined }), requestCode: offer.request_code, destination: offer.destination } });
    } catch (error) {
      return next(error);
    }
  });

  router.post('/offers/:offerId/export/aviat-crm', requireCapability(capabilities.requestWrite), async (request, response, next) => {
    if (request.auth.business_type !== 'agency') return fail(response, 403, 'ROLE_FORBIDDEN', 'Only the requesting agency can export an offer to Aviat CRM.');
    const input = parseWith(aviatCrmExportSchema, request.body ?? {});
    if (input.error) return fail(response, 400, 'VALIDATION_ERROR', input.error);
    try {
      const result = await pool.query(
        `SELECT f.*, r.agency_organization_id, r.request_code, r.destination, r.destination_country,
                r.travel_start_date::text AS travel_start_date, r.travel_end_date::text AS travel_end_date,
                r.travel_month, r.nights, r.adults, r.children, r.room_count AS request_room_count,
                r.trip_version, seller.name AS seller_name
         FROM offers f JOIN marketplace_requests r ON r.id = f.request_id
         JOIN organizations seller ON seller.id = f.seller_organization_id
         WHERE f.id = $1 AND r.agency_organization_id = $2 AND f.status IN ('submitted', 'shortlisted', 'accepted')`,
        [request.params.offerId, request.auth.organization_id],
      );
      const offerRow = result.rows[0];
      if (!offerRow) return fail(response, 404, 'OFFER_NOT_FOUND', 'Offer was not found.');

      const parts = await loadOfferParts(pool, [offerRow.id]);
      const dto = offerDto(offerRow, { ...parts(offerRow.id), request: requestFactsOf(offerRow), sellerName: offerRow.seller_name });
      const selectedOption = input.data.offer_option_id
        ? dto.options.find((option) => option.id === input.data.offer_option_id)
        : null;
      if (input.data.offer_option_id && !selectedOption) return fail(response, 400, 'OPTION_NOT_AVAILABLE', 'Choose an option included in this offer.');
      const selectedPrice = selectedOption ?? dto;
      const costMinor = selectedPrice.estimatedTotalMinor ?? selectedPrice.totalMinor ?? selectedPrice.ratePerNightMinor;
      if (!Number.isSafeInteger(costMinor) || costMinor < 0) return fail(response, 422, 'OFFER_PRICE_MISSING', 'This offer does not have a valid total price to export.');

      const multiplier = 1 + input.data.markup_percentage / 100;
      const priceMinor = Math.round(costMinor * multiplier);
      if (!Number.isSafeInteger(priceMinor)) return fail(response, 400, 'VALIDATION_ERROR', 'Markup produces a price outside the supported range.');
      const fractionDigits = new Intl.NumberFormat('en', { style: 'currency', currency: dto.currency }).resolvedOptions().maximumFractionDigits;
      const minorUnit = 10 ** fractionDigits;
      const itineraryDays = dto.itinerary.map((day, index) => ({
        day_number: Number(day.day) || index + 1,
        title: String(day.title ?? ''),
        activities: [day.destination, day.description].filter(Boolean).join(' / '),
        meals: '',
      }));
      const travelLabel = offerRow.travel_start_date && offerRow.travel_end_date
        ? `${dateText(offerRow.travel_start_date)} - ${dateText(offerRow.travel_end_date)}`
        : offerRow.travel_month;
      const title = [offerRow.request_code, offerRow.destination, travelLabel, offerRow.seller_name].filter(Boolean).join(' / ');
      let crmItinerary;
      try {
        crmItinerary = await crmItineraryCreate({
          apiBaseUrl: input.data.api_base_url,
          accessToken: input.data.access_token,
          itinerary: {
            title,
            destination: offerRow.destination,
            total_days: itineraryDays.length || Number(offerRow.nights) || null,
            status: 'draft',
            total_cost: Number((costMinor / minorUnit).toFixed(fractionDigits)),
            margin_percentage: input.data.markup_percentage,
            price_total: Number((priceMinor / minorUnit).toFixed(fractionDigits)),
            currency: dto.currency,
            days: itineraryDays,
          },
        });
      } catch {
        return fail(response, 502, 'CRM_EXPORT_FAILED', 'Aviat CRM export failed. Verify the API URL, access token, and itinerary permissions.');
      }
      return response.status(201).json({ crmItinerary: { ...crmItinerary, title }, priceTotalMinor: priceMinor, currency: dto.currency });
    } catch (error) {
      return next(error);
    }
  });

  router.get('/offers/:offerId/revisions', async (request, response, next) => {
    try {
      const owner = await pool.query(
        `SELECT f.seller_organization_id, r.agency_organization_id FROM offers f
         JOIN marketplace_requests r ON r.id = f.request_id WHERE f.id = $1`,
        [request.params.offerId],
      );
      if (!owner.rowCount || (owner.rows[0].seller_organization_id !== request.auth.organization_id && owner.rows[0].agency_organization_id !== request.auth.organization_id)) return fail(response, 404, 'OFFER_NOT_FOUND', 'Offer was not found.');
      const result = await pool.query('SELECT revision_number, snapshot, created_at FROM offer_revisions WHERE offer_id = $1 ORDER BY revision_number DESC', [request.params.offerId]);
      return response.json({ revisions: result.rows.map((revision) => ({ revision: revision.revision_number, snapshot: revision.snapshot, createdAt: revision.created_at })) });
    } catch (error) {
      return next(error);
    }
  });

  router.put('/offers/:offerId', requireCapability(capabilities.offerWrite), async (request, response, next) => {
    if (!['dmc', 'hotelier'].includes(request.auth.business_type)) return fail(response, 403, 'ROLE_FORBIDDEN', 'Only the seller can revise its offer.');
    const offerKind = request.auth.business_type === 'dmc' ? 'land_package' : 'hotel_room';
    const input = parseWith(offerSchemaFor(offerKind), request.body);
    if (input.error) return fail(response, 400, 'VALIDATION_ERROR', input.error);
    const offerInput = input.data;
    const acknowledgedTripVersion = parseTripVersion(request.body?.trip_version);
    if (acknowledgedTripVersion === undefined) return fail(response, 400, 'VALIDATION_ERROR', 'Trip version must be a positive whole number.');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const current = await client.query(
        `SELECT f.*, r.agency_organization_id, r.response_deadline, r.adults, r.children, r.nights,
                r.room_count AS request_room_count, r.trip_version, r.status AS request_status,
                r.travel_start_date::text AS stay_start_date, r.travel_end_date::text AS stay_end_date,
                (SELECT n.id FROM offer_negotiations n WHERE n.offer_id = f.id AND n.status = 'open') AS open_negotiation_id
         FROM offers f JOIN marketplace_requests r ON r.id = f.request_id
         WHERE f.id = $1 AND f.seller_organization_id = $2 AND r.status IN ('open', 'closed')
           AND f.status IN ('submitted', 'shortlisted') FOR UPDATE OF f`,
        [request.params.offerId, request.auth.organization_id],
      );
      const answersNegotiation = Boolean(current.rows[0]?.open_negotiation_id);
      // An agency's open revision request or counter-offer lets the seller answer after the deadline.
      if (!current.rowCount || (current.rows[0].request_status !== 'open' && !answersNegotiation)) {
        await client.query('ROLLBACK');
        return fail(response, 404, 'OFFER_NOT_EDITABLE', 'This active offer was not found.');
      }
      const oldOffer = current.rows[0];
      if (!answersNegotiation && new Date(oldOffer.response_deadline) <= new Date()) {
        await client.query('ROLLBACK');
        return fail(response, 409, 'RESPONSE_DEADLINE_PASSED', 'Offers cannot be revised after the response deadline.');
      }
      if (oldOffer.offer_kind !== offerKind) {
        await client.query('ROLLBACK');
        return fail(response, 403, 'ROLE_FORBIDDEN', 'This offer type does not belong to your seller role.');
      }
      if (acknowledgedTripVersion != null && acknowledgedTripVersion !== Number(oldOffer.trip_version)) {
        await client.query('ROLLBACK');
        return fail(response, 409, 'TRIP_CHANGED', 'The agency changed the trip details again. Review the latest details before revising.');
      }
      if (offerKind === 'hotel_room') {
        // A revised hotel offer cannot quote nights the hotel has blocked since it first offered.
        const block = await findStayBlock(client, request.auth.organization_id, offeredRoomTypes(offerInput), oldOffer.stay_start_date, oldOffer.stay_end_date);
        if (block) {
          await client.query('ROLLBACK');
          return fail(response, ...stayBlockedError(block));
        }
      }
      // A revision only re-confirms the offer when the seller says which trip version it priced.
      const confirmedTripVersion = acknowledgedTripVersion ?? oldOffer.confirmed_trip_version;
      const reconfirmed = confirmedTripVersion > oldOffer.confirmed_trip_version;
      const requestFacts = requestFactsOf(oldOffer);
      await recordOfferRevision(client, oldOffer, requestFacts);
      const revised = await client.query(
        `UPDATE offers SET total_minor = $2, rate_per_night_minor = $3, room_type = $4,
           currency = $5, inclusions = $6, exclusions = $7, meal_plan = $8,
           cancellation_policy = $9, validity_until = $10, free_cancellation_until = $11,
           deposit_percent = $12, balance_due_days_before_travel = $13, payment_notes = $14,
           room_count = $15, taxes_included = $16, availability_confirmed = $17,
           confirmed_trip_version = $18, reconfirmed_at = CASE WHEN $19 THEN NOW() ELSE reconfirmed_at END,
           hotel_category = $20, option_label = $21,
           itinerary = $22,
           status = 'submitted', updated_at = NOW()
         WHERE id = $1 RETURNING *`,
        [oldOffer.id, offerInput.total_minor ?? null, offerInput.rate_per_night_minor ?? null, offerInput.room_type ?? null,
          offerInput.currency, offerInput.inclusions, offerInput.exclusions, offerInput.meal_plan ?? null,
          offerInput.cancellation_policy, offerInput.validity_until, offerInput.free_cancellation_until,
          offerInput.deposit_percent, offerInput.balance_due_days_before_travel, offerInput.payment_notes,
          offerInput.room_count ?? null, offerInput.taxes_included ?? null, offerInput.availability_confirmed ?? null,
          confirmedTripVersion, reconfirmed, offerInput.hotel_category ?? null, offerInput.option_label, JSON.stringify(offerInput.itinerary ?? [])],
      );
      await replaceLineItems(client, oldOffer.id, offerInput.line_items ?? [], randomUUID);
      await replaceOptions(client, oldOffer.id, offerInput.options, randomUUID);
      if (answersNegotiation) {
        await client.query("UPDATE offer_negotiations SET status = 'revised', responded_by_user_id = $2, responded_at = NOW() WHERE id = $1", [oldOffer.open_negotiation_id, request.auth.user_id]);
      }
      const parts = await loadOfferParts(client, [oldOffer.id]);
      const revisedTitle = answersNegotiation ? 'Seller revised an offer as you asked' : reconfirmed ? 'Seller revised an offer for the changed trip' : 'Seller revised an offer';
      await recordOrganizationEvent(client, { organizationId: request.auth.organization_id, actorUserId: request.auth.user_id, action: 'offer.revised', details: { offerId: oldOffer.id, requestId: oldOffer.request_id, offerKind, answersNegotiation, reconfirmed } });
      await notify(client, oldOffer.agency_organization_id, 'offer_revised', revisedTitle, `${oldOffer.request_id} / ${request.auth.organization_name}`, { offerId: oldOffer.id, requestId: oldOffer.request_id });
      await client.query('COMMIT');
      return response.json({ offer: offerDto(revised.rows[0], { ...parts(oldOffer.id), request: requestFacts }) });
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      return next(error);
    } finally {
      client.release();
    }
  });

  router.post('/offers/:offerId/reconfirm', requireCapability(capabilities.offerWrite), async (request, response, next) => {
    if (!['dmc', 'hotelier'].includes(request.auth.business_type)) return fail(response, 403, 'ROLE_FORBIDDEN', 'Only the seller can re-confirm its offer.');
    if (!uuidPattern.test(request.params.offerId)) return fail(response, 404, 'OFFER_NOT_EDITABLE', 'This active offer was not found.');
    const acknowledgedTripVersion = parseTripVersion(request.body?.trip_version);
    if (acknowledgedTripVersion == null) return fail(response, 400, 'VALIDATION_ERROR', 'Send the trip version you are re-confirming.');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const current = await client.query(
        `SELECT f.*, r.agency_organization_id, r.request_code, r.destination, r.response_deadline, r.adults, r.children, r.nights,
                r.room_count AS request_room_count, r.trip_version
         FROM offers f JOIN marketplace_requests r ON r.id = f.request_id
         WHERE f.id = $1 AND f.seller_organization_id = $2 AND r.status = 'open'
           AND f.status IN ('submitted', 'shortlisted') FOR UPDATE OF f`,
        [request.params.offerId, request.auth.organization_id],
      );
      const offer = current.rows[0];
      const reject = async (status, code, message) => {
        await client.query('ROLLBACK');
        return fail(response, status, code, message);
      };
      if (!offer) return reject(404, 'OFFER_NOT_EDITABLE', 'This active offer was not found.');
      if (new Date(offer.response_deadline) <= new Date()) return reject(409, 'RESPONSE_DEADLINE_PASSED', 'Offers cannot be re-confirmed after the response deadline.');
      if (offer.confirmed_trip_version >= offer.trip_version) return reject(409, 'OFFER_ALREADY_CONFIRMED', 'This offer already matches the current trip details.');
      if (acknowledgedTripVersion !== Number(offer.trip_version)) return reject(409, 'TRIP_CHANGED', 'The agency changed the trip details again. Review the latest details before re-confirming.');
      if (new Date(offer.validity_until) <= new Date()) return reject(409, 'OFFER_EXPIRED', 'This offer is no longer valid. Revise it with a new validity date instead.');

      const requestFacts = requestFactsOf(offer);
      await recordOfferRevision(client, offer, requestFacts);
      const updated = await client.query(
        'UPDATE offers SET confirmed_trip_version = $2, reconfirmed_at = NOW(), updated_at = NOW() WHERE id = $1 RETURNING *',
        [offer.id, offer.trip_version],
      );
      const parts = await loadOfferParts(client, [offer.id]);
      await recordOrganizationEvent(client, { organizationId: request.auth.organization_id, actorUserId: request.auth.user_id, action: 'offer.reconfirmed', details: { offerId: offer.id, requestId: offer.request_id, requestCode: offer.request_code, tripVersion: Number(offer.trip_version) } });
      await notify(client, offer.agency_organization_id, 'offer_reconfirmed', 'Seller re-confirmed an offer', `${offer.request_code} / ${request.auth.organization_name} / Same price for the changed trip`, { offerId: offer.id, requestId: offer.request_id, requestCode: offer.request_code });
      await client.query('COMMIT');
      return response.json({ offer: offerDto(updated.rows[0], { ...parts(offer.id), request: requestFacts }) });
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      return next(error);
    } finally {
      client.release();
    }
  });
}
