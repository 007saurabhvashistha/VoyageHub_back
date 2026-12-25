import { getSetting } from './platformSettings.js';
import { config, isCurrencyCode } from '../config/index.js';
import { audienceFor, groupTypes as groupTypeOptions, hotelCategories, mealPlans as mealPlanOptions, requestVisibilities, requirementTypes, serviceTypes as serviceOptions, travellerTypes, valuesOf } from '../config/referenceData.js';
import { containsContactDetails } from '../utils/contactDetails.js';
import { resolveActiveDestinations } from './destinations.js';

export const groupTypes = valuesOf(groupTypeOptions);
export const mealPlans = valuesOf(mealPlanOptions);
export const serviceTypes = valuesOf(serviceOptions);
export const hotelCategoryValues = valuesOf(hotelCategories);
export const visibilities = valuesOf(requestVisibilities);
export const requirementTypeValues = valuesOf(requirementTypes);
export const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const hourMs = 60 * 60 * 1000;
export const dayMs = 24 * hourMs;

export function validDate(value) {
  return typeof value === 'string'
    && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && !Number.isNaN(Date.parse(`${value}T00:00:00Z`))
    && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
}

// null when omitted, undefined when malformed.
export function parseTripVersion(value) {
  if (value == null) return null;
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

// Trip details are the fields an agency may change after publishing; sellers must re-confirm when they do.
export function validTrip(body) {
  const travelMonth = typeof body.travel_month === 'string' ? body.travel_month : null;
  const hasDates = validDate(body.travel_start_date) && validDate(body.travel_end_date) && body.travel_end_date > body.travel_start_date;
  const hasMonth = typeof travelMonth === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(travelMonth);
  const nights = Number(body.nights);
  const adults = Number(body.adults);
  const children = Number(body.children ?? 0);
  const infants = Number(body.infants ?? 0);
  const childAges = Array.isArray(body.child_ages) ? body.child_ages.map(Number) : [];
  const specialRequests = typeof body.special_requests === 'string' ? body.special_requests.trim() || null : null;
  const childAgeRange = travellerTypes.find((type) => type.value === 'child');

  if (!hasDates && !hasMonth) return { error: 'Provide exact travel dates or a travel month.' };
  if (hasDates && travelMonth) return { error: 'Choose exact dates or a travel month, not both.' };
  if (!Number.isInteger(nights) || nights < 1 || nights > 90) return { error: 'Nights must be between 1 and 90.' };
  if (hasDates && Math.ceil((Date.parse(`${body.travel_end_date}T00:00:00Z`) - Date.parse(`${body.travel_start_date}T00:00:00Z`)) / 86400000) !== nights) return { error: 'Nights must match the selected travel dates.' };
  if (!Number.isInteger(adults) || adults < 1 || adults > 100) return { error: 'Adults must be between 1 and 100.' };
  if (!Number.isInteger(children) || children < 0 || children > 80) return { error: 'Children must be between 0 and 80.' };
  if (!Number.isInteger(infants) || infants < 0 || infants > 40) return { error: 'Infants must be between 0 and 40.' };
  if (childAges.length && (childAges.length !== children || childAges.some((age) => !Number.isInteger(age) || age < childAgeRange.minAge || age > childAgeRange.maxAge))) return { error: `Provide one valid age for each child (${childAgeRange.minAge}-${childAgeRange.maxAge}).` };
  if (specialRequests && (specialRequests.length > 2000 || containsContactDetails(specialRequests))) return { error: 'Special requests must be under 2000 characters and cannot include contact details or external links.', code: containsContactDetails(specialRequests) ? 'CONTACT_DETAILS_NOT_ALLOWED' : 'VALIDATION_ERROR' };
  if (body.room_count != null && (!Number.isInteger(Number(body.room_count)) || Number(body.room_count) < 1 || Number(body.room_count) > 50)) return { error: 'Room count must be between 1 and 50.' };

  return {
    travelStartDate: hasDates ? body.travel_start_date : null,
    travelEndDate: hasDates ? body.travel_end_date : null,
    travelMonth: hasMonth ? travelMonth : null,
    nights,
    adults,
    children,
    infants,
    childAges,
    specialRequests,
    roomCount: body.room_count == null ? null : Number(body.room_count),
  };
}

export function validDeadline(value) {
  const deadline = typeof value === 'string' ? new Date(value) : null;
  if (!deadline || Number.isNaN(deadline.getTime())
    || deadline < new Date(Date.now() + config.requestDeadline.minHours * hourMs)
    || deadline > new Date(Date.now() + config.requestDeadline.maxDays * dayMs)) {
    return { error: `Response deadline must be between ${config.requestDeadline.minHours} hour(s) and ${config.requestDeadline.maxDays} days from now.` };
  }
  return { deadline };
}

// Ordered stops; the legacy single destination_id is accepted as a one-stop list.
export function validStops(body) {
  const raw = Array.isArray(body.destinations)
    ? body.destinations
    : typeof body.destination_id === 'string' ? [{ destination_id: body.destination_id }] : [];
  if (!raw.length) return { error: 'Choose a destination from the destination list.' };
  const stops = [];
  for (const item of raw) {
    const destinationId = typeof item === 'string' ? item : item?.destination_id;
    const nights = item?.nights == null || item.nights === '' ? null : Number(item.nights);
    if (typeof destinationId !== 'string' || !uuidPattern.test(destinationId)) return { error: 'Choose each destination from the destination list.' };
    if (nights != null && (!Number.isInteger(nights) || nights < 1 || nights > 90)) return { error: 'Nights per destination must be between 1 and 90.' };
    stops.push({ destinationId, nights });
  }
  if (new Set(stops.map((stop) => stop.destinationId)).size !== stops.length) return { error: 'Choose each destination only once.' };
  return { stops };
}

// Rule: a hotel-only lead has one destination and only hotel services; anything else is an itinerary.
export function validRequirement(requirementType, services, stops, nights) {
  if (!requirementTypeValues.has(requirementType)) return { error: 'Choose whether you need a hotel only or a full itinerary.', code: 'VALIDATION_ERROR' };
  const definition = requirementTypes.find((item) => item.value === requirementType);
  const disallowed = services.filter((service) => !serviceOptions.find((option) => option.value === service)?.allowedFor.includes(requirementType));
  if (disallowed.length) return { error: `A ${definition.label.toLowerCase()} lead cannot include: ${disallowed.join(', ')}. Choose the itinerary type instead.`, code: 'REQUIREMENT_TYPE_MISMATCH' };
  if (definition.maxDestinations != null && stops.length > definition.maxDestinations) return { error: `A ${definition.label.toLowerCase()} lead has ${definition.maxDestinations} destination. Choose the itinerary type for multi-stop trips.`, code: 'REQUIREMENT_TYPE_MISMATCH' };
  const stopNights = stops.map((stop) => stop.nights).filter((value) => value != null);
  const totalStopNights = stopNights.reduce((sum, value) => sum + value, 0);
  if (totalStopNights > nights || (stopNights.length === stops.length && stops.length > 1 && totalStopNights !== nights)) {
    return { error: 'Nights per destination must add up to the trip nights.', code: 'VALIDATION_ERROR' };
  }
  return {};
}

export function validRequest(body) {
  const services = Array.isArray(body.services) ? [...new Set(body.services)] : [];
  const budgetMin = body.budget_min_minor == null ? null : Number(body.budget_min_minor);
  const budgetMax = body.budget_max_minor == null ? null : Number(body.budget_max_minor);
  const budgetCurrency = typeof body.budget_currency === 'string' ? body.budget_currency.toUpperCase() : null;
  const visibility = body.visibility ?? 'open';
  const invitedSellerIds = Array.isArray(body.invited_seller_ids) ? [...new Set(body.invited_seller_ids)] : [];

  const stops = validStops(body);
  if (stops.error) return stops;
  const trip = validTrip(body);
  if (trip.error) return trip;
  if (trip.children > 0 && trip.childAges.length !== trip.children) return { error: 'Provide one age for each child.' };
  if (!groupTypes.has(body.group_type)) return { error: 'Choose a supported group type.' };
  if (!services.length || services.length > serviceTypes.size || services.some((service) => !serviceTypes.has(service))) return { error: 'Choose one or more supported services.' };
  const requirement = validRequirement(body.requirement_type, services, stops.stops, trip.nights);
  if (requirement.error) return requirement;
  if (body.hotel_category != null && !hotelCategoryValues.has(Number(body.hotel_category))) return { error: 'Choose a supported hotel category.' };
  if (body.meal_plan != null && !mealPlans.has(body.meal_plan)) return { error: 'Choose a supported meal plan.' };
  const deadline = validDeadline(body.response_deadline);
  if (deadline.error) return deadline;
  if ((budgetMin == null) !== (budgetMax == null)) return { error: 'Provide both budget bounds or neither.' };
  if (budgetMin != null && (!Number.isSafeInteger(budgetMin) || !Number.isSafeInteger(budgetMax) || budgetMin < 0 || budgetMax < budgetMin || !isCurrencyCode(budgetCurrency))) return { error: 'Budget requires valid minor-unit bounds and an ISO currency code.' };
  if (!visibilities.has(visibility)) return { error: 'Choose open, invite-only, or open and invited visibility.' };
  if (invitedSellerIds.length > config.maxInvitedSuppliers || invitedSellerIds.some((id) => typeof id !== 'string' || !uuidPattern.test(id))) return { error: `Invite up to ${config.maxInvitedSuppliers} verified suppliers.` };
  if (visibility === 'open' && invitedSellerIds.length) return { error: 'Open requests cannot include invited suppliers. Choose invite-only or open and invited visibility.' };
  if (visibility === 'invite_only' && !invitedSellerIds.length) return { error: 'Invite at least one verified supplier for an invite-only request.' };

  return {
    stops: stops.stops,
    requirementType: body.requirement_type,
    ...trip,
    groupType: body.group_type,
    hotelCategory: body.hotel_category == null ? null : Number(body.hotel_category),
    mealPlan: body.meal_plan ?? null,
    services,
    budgetMin,
    budgetMax,
    budgetCurrency: budgetMin == null ? null : budgetCurrency,
    responseDeadline: deadline.deadline,
    visibility,
    invitedSellerIds,
  };
}

export const dateText = (value) => value instanceof Date ? value.toISOString().slice(0, 10) : value ?? null;

export function travellersText(adults, children, infants) {
  const parts = [`${adults} adults`];
  if (children) parts.push(`${children} children`);
  if (infants) parts.push(`${infants} infants`);
  return parts.join(', ');
}

// Stored in request_trip_changes and compared to detect a real change.
export function tripFields(row) {
  return {
    travel_start_date: dateText(row.travel_start_date),
    travel_end_date: dateText(row.travel_end_date),
    travel_month: row.travel_month ?? null,
    nights: Number(row.nights),
    adults: Number(row.adults),
    children: Number(row.children ?? 0),
    infants: Number(row.infants ?? 0),
    child_ages: row.child_ages ?? [],
    special_requests: row.special_requests ?? null,
    room_count: row.room_count == null ? null : Number(row.room_count),
  };
}

export function tripDto(trip) {
  return {
    travelStartDate: trip.travel_start_date,
    travelEndDate: trip.travel_end_date,
    travelMonth: trip.travel_month,
    dates: trip.travel_start_date && trip.travel_end_date ? `${trip.travel_start_date} - ${trip.travel_end_date}` : trip.travel_month,
    nights: trip.nights,
    adults: trip.adults,
    children: trip.children,
    infants: trip.infants,
    childAges: trip.child_ages ?? [],
    specialRequests: trip.special_requests ?? null,
    travelers: travellersText(trip.adults, trip.children, trip.infants),
    roomCount: trip.room_count,
  };
}

export function tripChangeDto(row) {
  return {
    version: row.trip_version,
    changedAt: row.created_at,
    note: row.note,
    previous: tripDto(row.previous_trip),
    current: tripDto(row.current_trip),
  };
}

export function requestDto(row) {
  const startDate = row.travel_start_date ? dateText(row.travel_start_date) : null;
  const endDate = row.travel_end_date ? dateText(row.travel_end_date) : null;
  return {
    id: row.id,
    requestCode: row.request_code,
    destination: row.destination,
    destinationId: row.destination_id ?? null,
    destinationCountry: row.destination_country,
    country: row.destination_country,
    travelStartDate: startDate,
    travelEndDate: endDate,
    travelMonth: row.travel_month,
    dates: startDate && endDate ? `${startDate} - ${endDate}` : row.travel_month,
    nights: row.nights,
    adults: row.adults,
    children: row.children,
    infants: row.infants,
    childAges: row.child_ages ?? [],
    specialRequests: row.special_requests ?? null,
    travelers: travellersText(row.adults, row.children, row.infants),
    groupType: row.group_type,
    hotelCategory: row.hotel_category,
    roomCount: row.room_count,
    mealPlan: row.meal_plan,
    services: row.services,
    budgetMinMinor: row.budget_min_minor,
    budgetMaxMinor: row.budget_max_minor,
    budgetCurrency: row.budget_currency,
    responseDeadline: row.response_deadline,
    deadline: row.response_deadline ? new Date(row.response_deadline).toLocaleDateString('en', { day: '2-digit', month: 'short' }) : '',
    status: row.status,
    lifecycleStatus: requestLifecycleStatus(row),
    visibility: row.visibility,
    closedAt: row.closed_at ?? null,
    offers: Number(row.offer_count ?? 0),
    agencyName: row.agency_name,
    agencyVerified: Boolean(row.agency_verified),
    tripVersion: Number(row.trip_version ?? 1),
    tripChangedAt: row.trip_changed_at ?? null,
    requirementType: row.requirement_type,
    destinations: row.stops ?? [],
    destinationUnresolved: Boolean(row.destination_unresolved),
    externalReference: row.external_reference ?? null,
    importedAt: row.imported_at ?? null,
    awardedAt: row.awarded_at ?? null,
    awardUndoUntil: row.awarded_at && row.award_undoable ? new Date(new Date(row.awarded_at).getTime() + config.awards.undoWindowMs).toISOString() : null,
  };
}

export function sellerRequestDto(row, offerLimit) {
  const offers = Number(row.offer_count ?? 0);
  return {
    ...requestDto(row),
    // The agency's CRM reference and import time are its internal data, not part of the brief sellers quote on.
    externalReference: undefined,
    importedAt: undefined,
    agencyRating: {
      count: Number(row.agency_rating_count ?? 0),
      average: row.agency_rating_average == null ? null : Number(row.agency_rating_average),
    },
    offerLimit,
    offerLimitReached: offers >= offerLimit,
    hasActiveOffer: Boolean(row.my_offer_id),
    myOfferId: row.my_offer_id ?? null,
    needsReconfirmation: Boolean(row.needs_reconfirmation),
    matchType: row.match_type ?? null,
    matchingProperties: row.matching_properties ?? [],
    tripChange: row.last_change_version ? tripChangeDto({ trip_version: row.last_change_version, created_at: row.last_change_at, note: row.last_change_note, previous_trip: row.last_change_previous, current_trip: row.last_change_current }) : null,
  };
}

// Ordered stops per request for DTOs: [{ destinationId, name, kind, nights }].
export async function loadStops(db, requestIds) {
  const byRequest = new Map(requestIds.map((id) => [id, []]));
  if (!requestIds.length) return byRequest;
  const result = await db.query(
    `SELECT rd.request_id, rd.destination_id, rd.nights, d.name, d.kind FROM request_destinations rd
     JOIN destinations d ON d.id = rd.destination_id WHERE rd.request_id = ANY($1::uuid[]) ORDER BY rd.request_id, rd.sequence`,
    [requestIds],
  );
  for (const row of result.rows) byRequest.get(row.request_id)?.push({ destinationId: row.destination_id, name: row.name, kind: row.kind, nights: row.nights });
  return byRequest;
}

export async function withStops(db, rows) {
  const stops = await loadStops(db, rows.map((row) => row.id));
  return rows.map((row) => ({ ...row, stops: stops.get(row.id) ?? [] }));
}

// Active destinations for the stops, with the hotel-only level rule from platform settings.
export async function resolveStops(db, requirementType, stops) {
  const resolved = await resolveActiveDestinations(db, stops.map((stop) => stop.destinationId));
  if (resolved.error) return resolved;
  if (audienceFor(requirementType) === 'hotelier') {
    const allowedKinds = await getSetting(db, 'hotel_lead_allowed_destination_kinds');
    if (!allowedKinds.includes(resolved.rows[0].kind)) return { error: `For a hotel-only lead choose a destination of type: ${allowedKinds.join(', ')}.` };
  }
  const maxStops = await getSetting(db, 'max_request_destinations');
  if (stops.length > maxStops) return { error: `Choose at most ${maxStops} destinations.` };
  return resolved;
}

export async function replaceStops(db, requestId, stops) {
  await db.query('DELETE FROM request_destinations WHERE request_id = $1', [requestId]);
  await db.query(
    `INSERT INTO request_destinations (request_id, sequence, destination_id, nights)
     SELECT $1, stop.sequence, stop.destination_id, stop.nights
     FROM unnest($2::uuid[], $3::int[]) WITH ORDINALITY AS stop(destination_id, nights, sequence)`,
    [requestId, stops.map((stop) => stop.destinationId), stops.map((stop) => stop.nights)],
  );
}

// Only allowlisted fields reach sellers; rebuilt whenever published trip details change.
export const refreshSellerSnapshotSql = `UPDATE marketplace_requests r SET seller_visible_snapshot = jsonb_build_object(
    'requestCode', r.request_code, 'destination', r.destination,
    'destinationCountry', r.destination_country, 'travelStartDate', r.travel_start_date,
    'travelEndDate', r.travel_end_date, 'travelMonth', r.travel_month,
    'nights', r.nights, 'adults', r.adults, 'children', r.children, 'infants', r.infants,
    'childAges', r.child_ages, 'specialRequests', r.special_requests,
    'groupType', r.group_type, 'hotelCategory', r.hotel_category, 'roomCount', r.room_count,
    'mealPlan', r.meal_plan, 'services', r.services, 'budgetMinMinor', r.budget_min_minor,
    'budgetMaxMinor', r.budget_max_minor, 'budgetCurrency', r.budget_currency,
    'responseDeadline', r.response_deadline, 'agencyName', o.name,
    'agencyVerified', (o.verified_at IS NOT NULL),
    'tripVersion', r.trip_version, 'tripChangedAt', r.trip_changed_at,
    'requirementType', r.requirement_type,
    'destinations', COALESCE((SELECT jsonb_agg(jsonb_build_object('destinationId', d.id, 'name', d.name, 'kind', d.kind, 'nights', rd.nights) ORDER BY rd.sequence)
      FROM request_destinations rd JOIN destinations d ON d.id = rd.destination_id WHERE rd.request_id = r.id), '[]'::jsonb)
  ) FROM organizations o WHERE r.id = $1 AND o.id = r.agency_organization_id`;

// An award decision can be undone only while every award in it is still before booking confirmation.
export const agencyAwardColumns = `(SELECT MIN(a.created_at) FROM awards a WHERE a.request_id = r.id) AS awarded_at,
  NOT EXISTS (SELECT 1 FROM awards a WHERE a.request_id = r.id AND a.status <> 'awarded') AS award_undoable,
  (EXISTS (SELECT 1 FROM awards a WHERE a.request_id = r.id AND a.status = 'booked')
    AND NOT EXISTS (SELECT 1 FROM awards a WHERE a.request_id = r.id AND a.status NOT IN ('booked', 'cancelled'))) AS all_awards_booked`;

// Booked is derived from the awards so stored request statuses (and every query that checks them) stay unchanged.
export function requestLifecycleStatus(row) {
  return row.status === 'awarded' && row.all_awards_booked ? 'booked' : row.status;
}

export function sellerResponseStatus(row) {
  if (row.has_active_offer) return 'offered';
  if (row.declined_at) return row.system_removed ? 'removed' : 'declined';
  return row.viewed_at ? 'viewed' : 'not_viewed';
}
