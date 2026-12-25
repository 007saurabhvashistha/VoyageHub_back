import { randomBytes, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { requireCapability } from '../../services/permissions.js';
import { config, isCurrencyCode } from '../../config/index.js';
import { audienceFor, capabilities, requirementTypes, serviceTypes as serviceOptions } from '../../config/referenceData.js';
import { containsContactDetails } from '../../utils/contactDetails.js';
import { parseWith } from '../../utils/validation.js';
import { resolveActiveDestinations } from '../../services/destinations.js';
import { findAudience, rerouteRequest, routeLabel, targetPublishedRequest } from '../../services/routing.js';
import { organizationIsActive } from '../../services/organizationLifecycle.js';
import { recordOrganizationEvent } from '../../services/organizationAudit.js';
import { fail, notify } from './shared.js';
import { tripChangeSchema, deadlineExtensionSchema, cancelRequestSchema } from './schemas.js';
import { groupTypes, hotelCategoryValues, requirementTypeValues, uuidPattern, hourMs, validDate, validTrip, validDeadline, validStops, validRequirement, validRequest, tripFields, tripDto, tripChangeDto, requestDto, loadStops, withStops, resolveStops, replaceStops, refreshSellerSnapshotSql } from '../../services/marketplaceRequests.js';

// Request create, audience preview, repost, publish, close, deadline, cancel and trip changes.
export function registerRequestLifecycleRoutes(router, { pool, writeLimiter }) {
  router.post('/requests', requireCapability(capabilities.requestWrite), writeLimiter, async (request, response, next) => {
    if (request.auth.business_type !== 'agency') return fail(response, 403, 'ROLE_FORBIDDEN', 'Only travel agencies can create marketplace requests.');
    const input = validRequest(request.body ?? {});
    if (input.error) return fail(response, 400, input.code ?? 'VALIDATION_ERROR', input.error);
    const id = randomUUID();
    const requestCode = `LX-${randomBytes(4).toString('hex').toUpperCase()}`;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const drafts = await client.query("SELECT COUNT(*)::int AS total FROM marketplace_requests WHERE agency_organization_id = $1 AND status = 'draft'", [request.auth.organization_id]);
      if (drafts.rows[0].total >= config.marketplaceCaps.draftRequests) {
        await client.query('ROLLBACK');
        return fail(response, 409, 'DRAFT_REQUEST_LIMIT_REACHED', `Your organization can keep up to ${config.marketplaceCaps.draftRequests} draft requests. Publish or cancel a draft before creating another.`);
      }
      const resolved = await resolveStops(client, input.requirementType, input.stops);
      if (resolved.error) {
        await client.query('ROLLBACK');
        return fail(response, 400, 'VALIDATION_ERROR', resolved.error);
      }
      const destination = resolved.rows[0];
      if (input.invitedSellerIds.length) {
        const eligible = await client.query(
           `SELECT o.id, o.business_type, p.accepting_requests FROM organizations o
           JOIN seller_profiles p ON p.organization_id = o.id
           WHERE o.id = ANY($1::uuid[]) AND o.id <> $2
             AND o.business_type IN ('dmc', 'hotelier') AND p.verification_status = 'approved' AND p.accepting_requests AND ${organizationIsActive('o')}`,
          [input.invitedSellerIds, request.auth.organization_id],
        );
        if (eligible.rowCount !== input.invitedSellerIds.length) {
          await client.query('ROLLBACK');
          return fail(response, 400, 'INVALID_INVITATION', 'Invite only verified, available DMCs and hotels from the supplier directory.');
        }
        const audience = audienceFor(input.requirementType);
        if (eligible.rows.some((row) => row.business_type !== audience)) {
          await client.query('ROLLBACK');
          return fail(response, 409, 'SELLER_TYPE_NOT_ELIGIBLE', `A ${requirementTypes.find((item) => item.value === input.requirementType).label.toLowerCase()} lead can only be sent to ${audience === 'hotelier' ? 'hotels' : 'DMCs'}.`);
        }
      }
      const result = await client.query(
        `INSERT INTO marketplace_requests (
           id, request_code, agency_organization_id, destination, destination_country,
           travel_start_date, travel_end_date, travel_month, nights, adults, children, infants,
           group_type, hotel_category, room_count, meal_plan, services,
           budget_min_minor, budget_max_minor, budget_currency, response_deadline, visibility, destination_id,
           requirement_type, child_ages, special_requests
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26)
         RETURNING *`,
        [id, requestCode, request.auth.organization_id, destination.name, destination.country_code,
          input.travelStartDate, input.travelEndDate, input.travelMonth, input.nights, input.adults,
          input.children, input.infants, input.groupType, input.hotelCategory, input.roomCount,
          input.mealPlan, input.services, input.budgetMin, input.budgetMax, input.budgetCurrency,
          input.responseDeadline, input.visibility, destination.id, input.requirementType, input.childAges, input.specialRequests],
      );
      await replaceStops(client, id, input.stops);
      for (const sellerId of input.invitedSellerIds) {
        await client.query('INSERT INTO request_invitations (request_id, seller_organization_id) VALUES ($1, $2)', [id, sellerId]);
      }
      const invited = await client.query(
        `SELECT o.id, o.name, o.business_type FROM request_invitations i
         JOIN organizations o ON o.id = i.seller_organization_id WHERE i.request_id = $1 ORDER BY o.name`,
        [id],
      );
      const [withRoute] = await withStops(client, result.rows);
      await client.query('COMMIT');
      const dto = requestDto({ ...withRoute, agency_name: request.auth.organization_name, agency_verified: request.auth.verified_at });
      return response.status(201).json({ request: { ...dto, invitedSellers: invited.rows.map((row) => ({ organizationId: row.id, name: row.name, type: row.business_type })) } });
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      return next(error);
    } finally {
      client.release();
    }
  });

  router.post('/requests/audience-preview', requireCapability(capabilities.requestWrite), async (request, response, next) => {
    if (request.auth.business_type !== 'agency') return fail(response, 403, 'ROLE_FORBIDDEN', 'Only travel agencies can preview a lead audience.');
    const body = request.body ?? {};
    if (!requirementTypeValues.has(body.requirement_type)) return fail(response, 400, 'VALIDATION_ERROR', 'Choose whether you need a hotel only or a full itinerary.');
    const stops = validStops(body);
    if (stops.error) return fail(response, 400, 'VALIDATION_ERROR', stops.error);
    const hotelCategory = body.hotel_category == null || body.hotel_category === '' ? null : Number(body.hotel_category);
    if (hotelCategory != null && !hotelCategoryValues.has(hotelCategory)) return fail(response, 400, 'VALIDATION_ERROR', 'Choose a supported hotel category.');
    const groupType = groupTypes.has(body.group_type) ? body.group_type : null;
    const adults = Number(body.adults ?? 0);
    const children = Number(body.children ?? 0);
    const infants = Number(body.infants ?? 0);
    const groupSize = [adults, children, infants].every(Number.isInteger) && adults >= 0 && children >= 0 && infants >= 0 ? adults + children + infants : null;
    const budgetMinMinor = body.budget_min_minor == null || body.budget_min_minor === '' ? null : Number(body.budget_min_minor);
    const budgetMaxMinor = body.budget_max_minor == null || body.budget_max_minor === '' ? null : Number(body.budget_max_minor);
    if ((budgetMinMinor == null) !== (budgetMaxMinor == null) || (budgetMinMinor != null && (!Number.isSafeInteger(budgetMinMinor) || !Number.isSafeInteger(budgetMaxMinor) || budgetMinMinor < 0 || budgetMaxMinor < budgetMinMinor || !isCurrencyCode(body.budget_currency)))) return fail(response, 400, 'VALIDATION_ERROR', 'Provide a valid request budget range and currency.');
    const travelStartDate = validDate(body.travel_start_date) && validDate(body.travel_end_date) && body.travel_end_date > body.travel_start_date ? body.travel_start_date : null;
    const travelEndDate = travelStartDate ? body.travel_end_date : null;
    const roomCount = body.room_count == null || body.room_count === '' ? null : Number(body.room_count);
    if (roomCount != null && (!Number.isInteger(roomCount) || roomCount < 1 || roomCount > 50)) return fail(response, 400, 'VALIDATION_ERROR', 'Room count must be between 1 and 50.');
    try {
      const resolved = await resolveStops(pool, body.requirement_type, stops.stops);
      if (resolved.error) return fail(response, 400, 'VALIDATION_ERROR', resolved.error);
      const audience = await findAudience(pool, {
        requirementType: body.requirement_type,
        destinationIds: stops.stops.map((stop) => stop.destinationId),
        hotelCategory,
        excludeOrganizationId: request.auth.organization_id,
        groupType,
        groupSize,
        budgetMinMinor,
        budgetMaxMinor,
        budgetCurrency: budgetMinMinor == null ? null : String(body.budget_currency).toUpperCase(),
        travelStartDate,
        travelEndDate,
        roomCount,
      });
      return response.json({
        audience: audienceFor(body.requirement_type),
        sellers: audience.length,
        fullMatches: audience.filter((row) => row.match_type === 'full').length,
        partialMatches: audience.filter((row) => row.match_type === 'partial').length,
        properties: audience.reduce((sum, row) => sum + row.matching_property_ids.length, 0),
      });
    } catch (error) {
      return next(error);
    }
  });

  // Copies a lead into a new draft, optionally switching its type (the only way to change type after publishing).
  router.post('/requests/:requestId/repost', requireCapability(capabilities.requestWrite), async (request, response, next) => {
    if (request.auth.business_type !== 'agency') return fail(response, 403, 'ROLE_FORBIDDEN', 'Only the owning agency can repost this request.');
    if (!uuidPattern.test(request.params.requestId)) return fail(response, 404, 'REQUEST_NOT_FOUND', 'Request was not found.');
    const nextType = request.body?.requirement_type;
    if (nextType != null && !requirementTypeValues.has(nextType)) return fail(response, 400, 'VALIDATION_ERROR', 'Choose a supported lead type.');
    const cancelOriginal = request.body?.cancel_original === true;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const current = await client.query('SELECT * FROM marketplace_requests WHERE id = $1 AND agency_organization_id = $2 FOR UPDATE', [request.params.requestId, request.auth.organization_id]);
      const original = current.rows[0];
      if (!original) {
        await client.query('ROLLBACK');
        return fail(response, 404, 'REQUEST_NOT_FOUND', 'Request was not found.');
      }
      const requirementType = nextType ?? original.requirement_type;
      const originalStops = (await loadStops(client, [original.id])).get(original.id);
      if (!originalStops.length) {
        await client.query('ROLLBACK');
        return fail(response, 409, 'DESTINATION_UNRESOLVED', 'Pick a destination for this lead before reposting it.');
      }
      const hotelServices = serviceOptions.filter((option) => option.allowedFor.includes(requirementType)).map((option) => option.value);
      const services = original.services.filter((service) => hotelServices.includes(service));
      const maxStops = requirementTypes.find((item) => item.value === requirementType).maxDestinations;
      const stops = originalStops.slice(0, maxStops ?? originalStops.length)
        .map((stop) => ({ destinationId: stop.destinationId, nights: maxStops === 1 ? null : stop.nights }));
      const resolved = await resolveStops(client, requirementType, stops);
      if (resolved.error) {
        await client.query('ROLLBACK');
        return fail(response, 409, 'VALIDATION_ERROR', `${resolved.error} Create a new lead instead.`);
      }
      const minimumDeadline = new Date(Date.now() + config.requestDeadline.minHours * hourMs);
      const deadline = new Date(original.response_deadline) > minimumDeadline ? original.response_deadline : new Date(Date.now() + config.requestDeadline.defaultHours * hourMs);
      const id = randomUUID();
      const created = await client.query(
        `INSERT INTO marketplace_requests (
           id, request_code, agency_organization_id, destination, destination_country, destination_id,
           travel_start_date, travel_end_date, travel_month, nights, adults, children, infants,
           group_type, hotel_category, room_count, meal_plan, services,
           budget_min_minor, budget_max_minor, budget_currency, response_deadline, visibility,
           requirement_type, reposted_from_request_id, child_ages, special_requests)
         SELECT $1, $2, agency_organization_id, destination, destination_country, destination_id,
           travel_start_date, travel_end_date, travel_month, nights, adults, children, infants,
           group_type, hotel_category, room_count, meal_plan, $3,
           budget_min_minor, budget_max_minor, budget_currency, $4, 'open', $5, id, child_ages, special_requests
         FROM marketplace_requests WHERE id = $6 RETURNING *`,
        [id, `LX-${randomBytes(4).toString('hex').toUpperCase()}`, services.length ? services : hotelServices.slice(0, 1), deadline, requirementType, original.id],
      );
      await replaceStops(client, id, stops);
      if (cancelOriginal && ['draft', 'open'].includes(original.status)) {
        await client.query("UPDATE marketplace_requests SET status = 'cancelled', closed_at = NOW(), updated_at = NOW() WHERE id = $1", [original.id]);
        const sellers = await client.query('SELECT seller_organization_id FROM request_targets WHERE request_id = $1 AND declined_at IS NULL', [original.id]);
        for (const seller of sellers.rows) {
          await notify(client, seller.seller_organization_id, 'request_cancelled', 'Request cancelled', `${original.request_code} / The agency cancelled this request.`, { requestId: original.id, requestCode: original.request_code });
        }
        await client.query(
          `UPDATE offers SET status = 'withdrawn', outcome_reason = 'Request cancelled by the agency.', updated_at = NOW()
           WHERE request_id = $1 AND status IN ('submitted', 'shortlisted')`,
          [original.id],
        );
      }
      const [withRoute] = await withStops(client, created.rows);
      await client.query('COMMIT');
      return response.status(201).json({ request: requestDto({ ...withRoute, agency_name: request.auth.organization_name, agency_verified: request.auth.verified_at }), originalCancelled: cancelOriginal && ['draft', 'open'].includes(original.status) });
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      return next(error);
    } finally {
      client.release();
    }
  });

  router.post('/requests/:requestId/publish', requireCapability(capabilities.requestWrite), async (request, response, next) => {
    if (request.auth.business_type !== 'agency') return fail(response, 403, 'ROLE_FORBIDDEN', 'Only the owning agency can publish this request.');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const current = await client.query(
        "SELECT * FROM marketplace_requests WHERE id = $1 AND agency_organization_id = $2 FOR UPDATE",
        [request.params.requestId, request.auth.organization_id],
      );
      if (!current.rowCount) {
        await client.query('ROLLBACK');
        return fail(response, 404, 'REQUEST_NOT_FOUND', 'Request was not found.');
      }
      if (current.rows[0].status !== 'draft') {
        await client.query('ROLLBACK');
        return fail(response, 409, 'REQUEST_NOT_DRAFT', 'Only a draft request can be published.');
      }
      if (new Date(current.rows[0].response_deadline) <= new Date()) {
        await client.query('ROLLBACK');
        return fail(response, 409, 'RESPONSE_DEADLINE_PASSED', 'The response deadline has passed. Create a new request with a future deadline.');
      }
      if (current.rows[0].destination_unresolved) {
        await client.query('ROLLBACK');
        return fail(response, 409, 'DESTINATION_UNRESOLVED', 'Pick a destination from the destination list before publishing.');
      }
      const updated = await client.query(
        `UPDATE marketplace_requests SET status = 'open', published_at = NOW(), updated_at = NOW()
         WHERE id = $1 RETURNING *`,
        [request.params.requestId],
      );
      const row = updated.rows[0];
      await client.query(refreshSellerSnapshotSql, [row.id]);
      const targeting = await targetPublishedRequest(client, row.id);
      await client.query(
        'UPDATE destinations SET lead_count = lead_count + 1 WHERE id IN (SELECT destination_id FROM request_destinations WHERE request_id = $1)',
        [row.id],
      );
      const [withRoute] = await withStops(client, [row]);
      await client.query('COMMIT');
      return response.json({
        request: { ...requestDto({ ...withRoute, agency_name: request.auth.organization_name, agency_verified: request.auth.verified_at }), status: 'open' },
        targetedSellerCount: targeting.targets.length,
        alerts: targeting.alerts,
      });
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      return next(error);
    } finally {
      client.release();
    }
  });

  router.post('/requests/:requestId/close', requireCapability(capabilities.requestWrite), async (request, response, next) => {
    if (request.auth.business_type !== 'agency') return fail(response, 403, 'ROLE_FORBIDDEN', 'Only the owning agency can close this request.');
    try {
      const result = await pool.query(
        `UPDATE marketplace_requests SET status = 'closed', closed_at = NOW(), updated_at = NOW()
         WHERE id = $1 AND agency_organization_id = $2 AND status = 'open' RETURNING id, request_code`,
        [request.params.requestId, request.auth.organization_id],
      );
      if (!result.rowCount) return fail(response, 404, 'REQUEST_NOT_OPEN', 'Open request was not found.');
      return response.json({ requestId: result.rows[0].id, requestCode: result.rows[0].request_code, status: 'closed' });
    } catch (error) {
      return next(error);
    }
  });

  router.patch('/requests/:requestId/deadline', requireCapability(capabilities.requestWrite), async (request, response, next) => {
    if (request.auth.business_type !== 'agency') return fail(response, 403, 'ROLE_FORBIDDEN', 'Only the owning agency can extend this deadline.');
    if (!uuidPattern.test(request.params.requestId)) return fail(response, 404, 'REQUEST_NOT_FOUND', 'Request was not found.');
    const input = parseWith(deadlineExtensionSchema, request.body);
    if (input.error) return fail(response, 400, 'VALIDATION_ERROR', input.error);
    const deadline = validDeadline(input.data.response_deadline);
    if (deadline.error) return fail(response, 400, 'VALIDATION_ERROR', deadline.error);
    if (containsContactDetails(input.data.note)) return fail(response, 400, 'CONTACT_DETAILS_NOT_ALLOWED', 'Remove contact details and external links from the deadline note.');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const current = await client.query(
        "SELECT id, request_code, response_deadline, status FROM marketplace_requests WHERE id = $1 AND agency_organization_id = $2 FOR UPDATE",
        [request.params.requestId, request.auth.organization_id],
      );
      const row = current.rows[0];
      if (!row) {
        await client.query('ROLLBACK');
        return fail(response, 404, 'REQUEST_NOT_FOUND', 'Request was not found.');
      }
      if (row.status !== 'open') {
        await client.query('ROLLBACK');
        return fail(response, 409, 'REQUEST_NOT_OPEN', 'Only an open request can have its deadline extended.');
      }
      if (deadline.deadline <= new Date(row.response_deadline)) {
        await client.query('ROLLBACK');
        return fail(response, 400, 'VALIDATION_ERROR', 'Choose a deadline later than the current deadline.');
      }
      const updated = await client.query('UPDATE marketplace_requests SET response_deadline = $2, updated_at = NOW() WHERE id = $1 RETURNING *', [row.id, deadline.deadline]);
      await client.query(
        `INSERT INTO request_deadline_changes (id, request_id, changed_by_user_id, previous_deadline, current_deadline, note)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [randomUUID(), row.id, request.auth.user_id, row.response_deadline, deadline.deadline, input.data.note],
      );
      await client.query(refreshSellerSnapshotSql, [row.id]);
      const sellers = await client.query('SELECT seller_organization_id FROM request_targets WHERE request_id = $1 AND declined_at IS NULL', [row.id]);
      for (const seller of sellers.rows) {
        await notify(client, seller.seller_organization_id, 'request_deadline_extended', 'Request deadline extended', `${row.request_code} / New deadline ${deadline.deadline.toISOString()}`, { requestId: row.id, requestCode: row.request_code, responseDeadline: deadline.deadline.toISOString() });
      }
      await client.query('COMMIT');
      return response.json({ requestId: row.id, requestCode: row.request_code, responseDeadline: updated.rows[0].response_deadline });
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      return next(error);
    } finally {
      client.release();
    }
  });

  router.post('/requests/:requestId/cancel', requireCapability(capabilities.requestWrite), async (request, response, next) => {
    if (request.auth.business_type !== 'agency') return fail(response, 403, 'ROLE_FORBIDDEN', 'Only the owning agency can cancel this request.');
    if (!uuidPattern.test(request.params.requestId)) return fail(response, 404, 'REQUEST_NOT_FOUND', 'Request was not found.');
    const input = parseWith(cancelRequestSchema, request.body ?? {});
    if (input.error) return fail(response, 400, 'VALIDATION_ERROR', input.error);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const current = await client.query(
        "SELECT id, request_code, status FROM marketplace_requests WHERE id = $1 AND agency_organization_id = $2 FOR UPDATE",
        [request.params.requestId, request.auth.organization_id],
      );
      const row = current.rows[0];
      if (!row) {
        await client.query('ROLLBACK');
        return fail(response, 404, 'REQUEST_NOT_FOUND', 'Request was not found.');
      }
      if (!['draft', 'open', 'closed'].includes(row.status)) {
        await client.query('ROLLBACK');
        return fail(response, 409, 'REQUEST_CANNOT_BE_CANCELLED', 'An awarded or booked request cannot be cancelled here.');
      }
      await client.query("UPDATE marketplace_requests SET status = 'cancelled', closed_at = NOW(), updated_at = NOW() WHERE id = $1", [row.id]);
      const sellers = await client.query('SELECT seller_organization_id FROM request_targets WHERE request_id = $1 AND declined_at IS NULL', [row.id]);
      for (const seller of sellers.rows) {
        await notify(client, seller.seller_organization_id, 'request_cancelled', 'Request cancelled', `${row.request_code}${input.data.note ? ` / ${input.data.note}` : ''}`, { requestId: row.id, requestCode: row.request_code });
      }
      await client.query(
        `UPDATE offers SET status = 'withdrawn', outcome_reason = $2, updated_at = NOW()
         WHERE request_id = $1 AND status IN ('submitted', 'shortlisted')`,
        [row.id, input.data.note ?? 'Request cancelled by the agency.'],
      );
      await recordOrganizationEvent(client, { organizationId: request.auth.organization_id, actorUserId: request.auth.user_id, action: 'request.cancelled', details: { requestId: row.id, requestCode: row.request_code, previousStatus: row.status } });
      await client.query('COMMIT');
      return response.json({ requestId: row.id, requestCode: row.request_code, status: 'cancelled' });
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      return next(error);
    } finally {
      client.release();
    }
  });

  router.patch('/requests/:requestId/trip', requireCapability(capabilities.requestWrite), async (request, response, next) => {
    if (request.auth.business_type !== 'agency') return fail(response, 403, 'ROLE_FORBIDDEN', 'Only the owning agency can change trip details.');
    if (!uuidPattern.test(request.params.requestId)) return fail(response, 404, 'REQUEST_NOT_FOUND', 'Request was not found.');
    const meta = parseWith(tripChangeSchema, request.body);
    if (meta.error) return fail(response, 400, 'VALIDATION_ERROR', meta.error);
    const trip = validTrip(request.body ?? {});
    if (trip.error) return fail(response, 400, 'VALIDATION_ERROR', trip.error);
    const requestedDeadline = meta.data.response_deadline ? validDeadline(meta.data.response_deadline) : null;
    if (requestedDeadline?.error) return fail(response, 400, 'VALIDATION_ERROR', requestedDeadline.error);
    if (containsContactDetails(meta.data.note)) return fail(response, 400, 'CONTACT_DETAILS_NOT_ALLOWED', 'Remove contact details and external links from the change note.');
    const stopInput = request.body?.destinations != null ? validStops({ destinations: request.body.destinations }) : null;
    if (stopInput?.error) return fail(response, 400, 'VALIDATION_ERROR', stopInput.error);
    const nextTrip = {
      travel_start_date: trip.travelStartDate,
      travel_end_date: trip.travelEndDate,
      travel_month: trip.travelMonth,
      nights: trip.nights,
      adults: trip.adults,
      children: trip.children,
      infants: trip.infants,
      child_ages: trip.childAges,
      special_requests: trip.specialRequests,
      room_count: trip.roomCount,
    };

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const current = await client.query(
        `SELECT *, travel_start_date::text AS start_text, travel_end_date::text AS end_text
         FROM marketplace_requests WHERE id = $1 AND agency_organization_id = $2 FOR UPDATE`,
        [request.params.requestId, request.auth.organization_id],
      );
      const row = current.rows[0];
      const reject = async (status, code, message) => {
        await client.query('ROLLBACK');
        return fail(response, status, code, message);
      };
      if (!row) return reject(404, 'REQUEST_NOT_FOUND', 'Request was not found.');
      if (row.status !== 'open') return reject(409, 'REQUEST_NOT_OPEN', 'Trip details can only be changed while the request is open for offers.');
      if (new Date(row.response_deadline) <= new Date()) return reject(409, 'RESPONSE_DEADLINE_PASSED', 'The response deadline has passed, so sellers can no longer re-confirm.');
      if (meta.data.trip_version !== Number(row.trip_version)) return reject(409, 'TRIP_CHANGED', 'These trip details were changed by someone else. Reload the request and try again.');
      if (request.body?.requirement_type != null && request.body.requirement_type !== row.requirement_type) {
        return reject(409, 'REQUIREMENT_TYPE_LOCKED', 'The lead type cannot change after publishing. Cancel this lead and repost it with the other type.');
      }
      const currentStops = (await loadStops(client, [row.id])).get(row.id);
      const stops = stopInput?.stops ?? currentStops.map((stop) => ({ destinationId: stop.destinationId, nights: stop.nights }));
      const requirement = validRequirement(row.requirement_type, row.services, stops, nextTrip.nights);
      if (requirement.code === 'REQUIREMENT_TYPE_MISMATCH') return reject(409, 'REQUIREMENT_TYPE_LOCKED', `${requirement.error} The lead type cannot change after publishing.`);
      if (requirement.error) return reject(400, 'VALIDATION_ERROR', requirement.error);
      if (stopInput) {
        const resolved = await resolveStops(client, row.requirement_type, stops);
        if (resolved.error) return reject(400, 'VALIDATION_ERROR', resolved.error);
      }
      const previousTrip = { ...tripFields({ ...row, travel_start_date: row.start_text, travel_end_date: row.end_text }), destinations: currentStops.map((stop) => ({ destination_id: stop.destinationId, name: stop.name, nights: stop.nights })) };
      const destinationsChanged = !isDeepStrictEqual(
        currentStops.map((stop) => [stop.destinationId, stop.nights]),
        stops.map((stop) => [stop.destinationId, stop.nights]),
      );
      const comparableNext = { ...nextTrip, destinations: previousTrip.destinations };
      if (isDeepStrictEqual(previousTrip, comparableNext) && !destinationsChanged) return reject(400, 'NO_TRIP_CHANGES', 'Change the dates, travellers, rooms or destinations before saving.');
      const currentDeadline = new Date(row.response_deadline);
      if (requestedDeadline && requestedDeadline.deadline < currentDeadline) return reject(400, 'VALIDATION_ERROR', 'After publishing, the response deadline can be extended but not shortened.');
      const deadline = requestedDeadline?.deadline ?? currentDeadline;
      if (deadline < new Date(Date.now() + config.requestDeadline.minHours * hourMs)) {
        return reject(409, 'DEADLINE_TOO_CLOSE', `Sellers need at least ${config.requestDeadline.minHours} hour(s) to re-confirm. Extend the response deadline with this change.`);
      }

      const updated = await client.query(
        `UPDATE marketplace_requests SET travel_start_date = $2, travel_end_date = $3, travel_month = $4, nights = $5,
           adults = $6, children = $7, infants = $8, child_ages = $9, special_requests = $10, room_count = $11, response_deadline = $12,
           trip_version = trip_version + 1, trip_changed_at = NOW(), updated_at = NOW()
         WHERE id = $1 RETURNING *`,
        [row.id, nextTrip.travel_start_date, nextTrip.travel_end_date, nextTrip.travel_month, nextTrip.nights,
          nextTrip.adults, nextTrip.children, nextTrip.infants, nextTrip.child_ages, nextTrip.special_requests, nextTrip.room_count, deadline],
      );
      const changed = updated.rows[0];
      let routing = null;
      if (destinationsChanged) {
        await replaceStops(client, row.id, stops);
        const primary = (await resolveActiveDestinations(client, [stops[0].destinationId])).rows[0];
        await client.query(
          'UPDATE marketplace_requests SET destination_id = $2, destination = $3, destination_country = $4 WHERE id = $1',
          [row.id, primary.id, primary.name, primary.country_code],
        );
        Object.assign(changed, { destination_id: primary.id, destination: primary.name, destination_country: primary.country_code });
        await client.query(
          'UPDATE destinations SET lead_count = lead_count + 1 WHERE id IN (SELECT destination_id FROM request_destinations WHERE request_id = $1) AND NOT (id = ANY($2::uuid[]))',
          [row.id, currentStops.map((stop) => stop.destinationId)],
        );
      }
      const newStops = (await loadStops(client, [row.id])).get(row.id);
      nextTrip.destinations = newStops.map((stop) => ({ destination_id: stop.destinationId, name: stop.name, nights: stop.nights }));
      const change = await client.query(
        `INSERT INTO request_trip_changes (id, request_id, trip_version, changed_by_user_id, previous_trip, current_trip, note)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
        [randomUUID(), row.id, changed.trip_version, request.auth.user_id, JSON.stringify(previousTrip), JSON.stringify(nextTrip), meta.data.note],
      );
      await client.query(refreshSellerSnapshotSql, [row.id]);
      if (destinationsChanged) routing = await rerouteRequest(client, row.id);
      const sellers = await client.query(
        `SELECT t.seller_organization_id, EXISTS (SELECT 1 FROM offers f WHERE f.request_id = t.request_id
           AND f.seller_organization_id = t.seller_organization_id AND f.status IN ('submitted', 'shortlisted')) AS has_offer
         FROM request_targets t
         WHERE t.request_id = $1 AND t.declined_at IS NULL AND NOT (t.seller_organization_id = ANY($2::uuid[]))`,
        [row.id, routing?.newlyMatched ?? []],
      );
      const summary = tripDto(nextTrip);
      for (const seller of sellers.rows) {
        await notify(client, seller.seller_organization_id, 'request_trip_changed',
          seller.has_offer ? 'Trip changed: re-confirm your offer' : 'Trip details changed',
          `${row.request_code} / ${routeLabel(newStops) || changed.destination} / ${summary.dates} / ${summary.travelers}`,
          { requestId: row.id, requestCode: row.request_code, tripVersion: changed.trip_version });
      }
      await client.query('COMMIT');
      return response.json({
        request: { ...requestDto({ ...changed, stops: newStops, agency_name: request.auth.organization_name, agency_verified: request.auth.verified_at }), tripChange: tripChangeDto(change.rows[0]) },
        offersAwaitingReconfirmation: sellers.rows.filter((seller) => seller.has_offer).length,
        routing: routing ? { newlyMatched: routing.newlyMatched.length, removed: routing.removed.length, grandfathered: routing.grandfathered.length } : null,
      });
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      return next(error);
    } finally {
      client.release();
    }
  });
}
