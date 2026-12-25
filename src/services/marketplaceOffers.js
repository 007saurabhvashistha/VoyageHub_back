import { randomUUID } from 'node:crypto';
import { loadLineItems, loadOptions, offerOptionDto, offerPricingDto, offerTermsDto } from './offerInput.js';
import { loadOpenNegotiations } from './offerNegotiations.js';
import { loadAttachments } from './marketplaceAttachments.js';
import { dateText } from './marketplaceRequests.js';

export function offerDto(row, { lineItems = [], options = [], attachments = [], openNegotiation = null, request, sellerName } = {}) {
  const minor = (value) => value == null ? null : Number(value);
  return {
    id: row.id,
    requestId: row.request_id,
    sellerOrganizationId: row.seller_organization_id,
    ...(sellerName ? { sellerName } : {}),
    kind: row.offer_kind,
    totalMinor: minor(row.total_minor),
    ratePerNightMinor: minor(row.rate_per_night_minor),
    roomType: row.room_type,
    mealPlan: row.meal_plan,
    hotelCategory: row.hotel_category ?? null,
    itinerary: row.itinerary ?? [],
    optionLabel: row.option_label ?? null,
    hotelPropertyId: row.hotel_property_id ?? null,
    ...(row.hotel_property_name !== undefined ? { hotelPropertyName: row.hotel_property_name } : {}),
    ...(row.match_type !== undefined ? { matchType: row.match_type } : {}),
    currency: row.currency,
    inclusions: row.inclusions,
    exclusions: row.exclusions,
    validityUntil: row.validity_until,
    status: row.status,
    outcomeReason: row.outcome_reason ?? null,
    createdAt: row.created_at,
    confirmedTripVersion: Number(row.confirmed_trip_version ?? 1),
    reconfirmedAt: row.reconfirmed_at ?? null,
    ...(request?.trip_version != null ? { needsReconfirmation: Number(row.confirmed_trip_version ?? 1) < Number(request.trip_version) } : {}),
    ...offerTermsDto(row),
    ...(request ? offerPricingDto(row, request) : {}),
    ...(request?.dates ? { dates: request.dates } : {}),
    ...(request?.published_at ? { responseTimeMinutes: Math.max(0, Math.round((new Date(row.created_at).getTime() - new Date(request.published_at).getTime()) / 60000)) } : {}),
    lineItems,
    options: options.map((option) => offerOptionDto(option, row, request)),
    attachments,
    openNegotiation,
  };
}

// Line items, alternative options, attachments and the open negotiation per offer id; read one after the other so a single client is safe.
export async function loadOfferParts(db, offerIds) {
  // Independent reads; on a transaction client they still run one after another on that connection.
  const [lineItems, options, attachments, negotiations] = await Promise.all([
    loadLineItems(db, offerIds),
    loadOptions(db, offerIds),
    loadAttachments(db, 'offer', offerIds),
    loadOpenNegotiations(db, offerIds),
  ]);
  return (offerId) => ({ lineItems: lineItems.get(offerId), options: options.get(offerId), attachments: attachments.get(offerId), openNegotiation: negotiations.get(offerId) ?? null });
}

// Stores the offer as it was before a change, so "which version was awarded" can always be answered.
export async function recordOfferRevision(client, offerRow, requestFacts) {
  const parts = await loadOfferParts(client, [offerRow.id]);
  const latest = await client.query('SELECT COALESCE(MAX(revision_number), 0) AS revision_number FROM offer_revisions WHERE offer_id = $1', [offerRow.id]);
  await client.query(
    'INSERT INTO offer_revisions (id, offer_id, revision_number, snapshot) VALUES ($1, $2, $3, $4)',
    [randomUUID(), offerRow.id, Number(latest.rows[0].revision_number) + 1, JSON.stringify(offerDto(offerRow, { ...parts(offerRow.id), request: requestFacts }))],
  );
}

export const requestFactsOf = (row) => {
  const startDate = row.travel_start_date ? dateText(row.travel_start_date) : null;
  const endDate = row.travel_end_date ? dateText(row.travel_end_date) : null;
  return {
    adults: row.adults,
    children: row.children,
    nights: row.nights,
    room_count: row.request_room_count,
    trip_version: row.trip_version,
    dates: startDate && endDate ? `${startDate} - ${endDate}` : row.travel_month ? `${row.travel_month} / ${row.nights} nights` : null,
  };
};
