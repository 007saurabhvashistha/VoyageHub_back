import { getMaxOffersPerRequest } from '../../services/platformSettings.js';
import { routingDeclinePrefix } from '../../services/routing.js';
import { loadOpenNegotiations } from '../../services/offerNegotiations.js';
import { sellerCanSeeRequest } from '../../services/requestConversations.js';
import { fail } from './shared.js';
import { listWindow, pageRows, windowedQuery } from '../../utils/pagination.js';
import { uuidPattern, tripChangeDto, requestDto, sellerRequestDto, withStops, agencyAwardColumns, sellerResponseStatus } from '../../services/marketplaceRequests.js';

// Request lists, request detail and per-seller response status.
export function registerRequestQueryRoutes(router, { pool }) {
  router.get('/requests', async (request, response, next) => {
    // Optional ?limit=&offset= (default 500, max 1000); X-Next-Offset is set when more requests exist.
    const window = listWindow(request.query);
    try {
      if (request.auth.business_type === 'agency') {
        const result = await pool.query(...windowedQuery(
            `SELECT r.*, o.name AS agency_name, o.verified_at IS NOT NULL AS agency_verified, ${agencyAwardColumns},
              (SELECT COUNT(*) FROM offers f JOIN seller_profiles p ON p.organization_id = f.seller_organization_id
               WHERE f.request_id = r.id AND p.verification_status = 'approved' AND f.status IN ('submitted', 'shortlisted', 'accepted')) AS offer_count
           FROM marketplace_requests r JOIN organizations o ON o.id = r.agency_organization_id
           WHERE r.agency_organization_id = $1 ORDER BY r.created_at DESC, r.id DESC`,
          [request.auth.organization_id],
          window,
        ));
        return response.json({ requests: (await withStops(pool, pageRows(response, result.rows, window))).map(requestDto) });
      }
      const result = await pool.query(...windowedQuery(
        `SELECT r.*, o.name AS agency_name, o.verified_at IS NOT NULL AS agency_verified,
          t.match_type,
          agency_rating.rating_count AS agency_rating_count,
          agency_rating.rating_average AS agency_rating_average,
          (SELECT COALESCE(jsonb_agg(jsonb_build_object('id', hp.id, 'name', hp.name) ORDER BY hp.name), '[]'::jsonb)
           FROM hotel_properties hp WHERE hp.id = ANY(t.matching_property_ids)) AS matching_properties,
          (SELECT COUNT(*) FROM offers f JOIN seller_profiles p ON p.organization_id = f.seller_organization_id
           WHERE f.request_id = r.id AND p.verification_status = 'approved' AND f.status IN ('submitted', 'shortlisted', 'accepted')) AS offer_count,
          mine.id AS my_offer_id,
          (mine.id IS NOT NULL AND mine.status <> 'accepted' AND mine.confirmed_trip_version < r.trip_version) AS needs_reconfirmation,
          change.trip_version AS last_change_version, change.created_at AS last_change_at, change.note AS last_change_note,
          change.previous_trip AS last_change_previous, change.current_trip AS last_change_current
         FROM request_targets t
         JOIN marketplace_requests r ON r.id = t.request_id
         JOIN organizations o ON o.id = r.agency_organization_id
         LEFT JOIN LATERAL (
           SELECT COUNT(*)::int AS rating_count, ROUND(AVG(review.rating)::numeric, 2) AS rating_average
           FROM organization_reviews review
           JOIN organizations reviewer ON reviewer.id = review.reviewer_organization_id
           WHERE review.reviewee_organization_id = r.agency_organization_id
             AND reviewer.business_type <> 'agency'
         ) agency_rating ON TRUE
         LEFT JOIN LATERAL (SELECT f.id, f.status, f.confirmed_trip_version FROM offers f
           WHERE f.request_id = r.id AND f.seller_organization_id = t.seller_organization_id
             AND f.status IN ('submitted', 'shortlisted', 'accepted') LIMIT 1) mine ON TRUE
         LEFT JOIN LATERAL (SELECT c.trip_version, c.created_at, c.note, c.previous_trip, c.current_trip FROM request_trip_changes c
           WHERE c.request_id = r.id ORDER BY c.trip_version DESC LIMIT 1) change ON TRUE
         WHERE t.seller_organization_id = $1 AND t.declined_at IS NULL
           AND ${sellerCanSeeRequest}
         ORDER BY r.response_deadline ASC, r.id`,
        [request.auth.organization_id],
        window,
      ));
      const rows = pageRows(response, result.rows, window);
      const [offerLimit, negotiations, rowsWithStops] = await Promise.all([
        getMaxOffersPerRequest(pool),
        loadOpenNegotiations(pool, rows.map((row) => row.my_offer_id).filter(Boolean)),
        withStops(pool, rows),
      ]);
      return response.json({ requests: rowsWithStops.map((row) => ({ ...sellerRequestDto(row, offerLimit), openNegotiation: negotiations.get(row.my_offer_id) ?? null })) });
    } catch (error) {
      return next(error);
    }
  });

  router.get('/requests/:requestId', async (request, response, next) => {
    try {
      if (request.auth.business_type === 'agency') {
        const result = await pool.query(
          `SELECT r.*, o.name AS agency_name, o.verified_at IS NOT NULL AS agency_verified, ${agencyAwardColumns},
                  (SELECT COUNT(*) FROM offers f JOIN seller_profiles p ON p.organization_id = f.seller_organization_id
                   WHERE f.request_id = r.id AND p.verification_status = 'approved' AND f.status IN ('submitted', 'shortlisted', 'accepted')) AS offer_count
           FROM marketplace_requests r JOIN organizations o ON o.id = r.agency_organization_id
           WHERE r.id = $1 AND r.agency_organization_id = $2`,
          [request.params.requestId, request.auth.organization_id],
        );
        if (!result.rowCount) return fail(response, 404, 'REQUEST_NOT_FOUND', 'Request was not found.');
        const [invited, changes, [withRoute]] = await Promise.all([
          pool.query(
            `SELECT o.id, o.name, o.business_type FROM request_invitations i
             JOIN organizations o ON o.id = i.seller_organization_id
             WHERE i.request_id = $1 ORDER BY o.name`,
            [request.params.requestId],
          ),
          pool.query('SELECT * FROM request_trip_changes WHERE request_id = $1 ORDER BY trip_version DESC', [request.params.requestId]),
          withStops(pool, result.rows),
        ]);
        return response.json({ request: { ...requestDto(withRoute), invitedSellers: invited.rows.map((row) => ({ organizationId: row.id, name: row.name, type: row.business_type })), tripChanges: changes.rows.map(tripChangeDto) } });
      }
      const result = await pool.query(
        `SELECT r.seller_visible_snapshot, t.match_type,
           (SELECT COALESCE(jsonb_agg(jsonb_build_object('id', hp.id, 'name', hp.name) ORDER BY hp.name), '[]'::jsonb)
            FROM hotel_properties hp WHERE hp.id = ANY(t.matching_property_ids)) AS matching_properties,
           change.* FROM request_targets t
         JOIN marketplace_requests r ON r.id = t.request_id
         LEFT JOIN LATERAL (SELECT c.trip_version, c.created_at, c.note, c.previous_trip, c.current_trip FROM request_trip_changes c
           WHERE c.request_id = r.id ORDER BY c.trip_version DESC LIMIT 1) change ON TRUE
         WHERE t.request_id = $1 AND t.seller_organization_id = $2 AND t.declined_at IS NULL
           AND ${sellerCanSeeRequest}`,
        [request.params.requestId, request.auth.organization_id],
      );
      if (!result.rowCount) return fail(response, 404, 'REQUEST_NOT_AVAILABLE', 'This request is not available to your organization.');
      const row = result.rows[0];
      // Only the first open is recorded so the agency can tell whether a matched seller has looked at the request.
      await pool.query(
        'UPDATE request_targets SET viewed_at = NOW() WHERE request_id = $1 AND seller_organization_id = $2 AND viewed_at IS NULL',
        [request.params.requestId, request.auth.organization_id],
      );
      return response.json({ request: { ...row.seller_visible_snapshot, matchType: row.match_type ?? null, matchingProperties: row.matching_properties ?? [], tripChange: row.trip_version ? tripChangeDto(row) : null } });
    } catch (error) {
      return next(error);
    }
  });

  router.get('/requests/:requestId/seller-responses', async (request, response, next) => {
    if (request.auth.business_type !== 'agency') return fail(response, 403, 'ROLE_FORBIDDEN', 'Seller responses are only available to the requesting agency.');
    if (!uuidPattern.test(request.params.requestId)) return fail(response, 404, 'REQUEST_NOT_FOUND', 'Request was not found.');
    try {
      const owned = await pool.query(
        'SELECT id, status, response_deadline FROM marketplace_requests WHERE id = $1 AND agency_organization_id = $2',
        [request.params.requestId, request.auth.organization_id],
      );
      if (!owned.rowCount) return fail(response, 404, 'REQUEST_NOT_FOUND', 'Request was not found.');
      // Decline text stays private to the seller; only verified sellers are listed.
      const result = await pool.query(
        `SELECT seller.id, seller.name, seller.business_type, t.match_type, t.matched_at, t.viewed_at, t.declined_at,
                (t.declined_at IS NOT NULL AND t.decline_reason LIKE $3) AS system_removed,
                EXISTS (SELECT 1 FROM offers f WHERE f.request_id = t.request_id AND f.seller_organization_id = t.seller_organization_id
                  AND f.status IN ('submitted', 'shortlisted', 'accepted')) AS has_active_offer
         FROM request_targets t
         JOIN organizations seller ON seller.id = t.seller_organization_id
         JOIN seller_profiles profile ON profile.organization_id = seller.id AND profile.verification_status = 'approved'
         WHERE t.request_id = $1
           AND EXISTS (SELECT 1 FROM marketplace_requests r WHERE r.id = t.request_id AND r.agency_organization_id = $2)
         ORDER BY seller.name`,
        [request.params.requestId, request.auth.organization_id, `${routingDeclinePrefix}%`],
      );
      const sellers = result.rows.map((row) => ({
        organizationId: row.id,
        name: row.name,
        type: row.business_type,
        matchType: row.match_type ?? null,
        matchedAt: row.matched_at,
        viewedAt: row.viewed_at ?? null,
        declinedAt: row.system_removed ? null : row.declined_at ?? null,
        responseStatus: sellerResponseStatus(row),
      }));
      const summary = { matched: 0, viewed: 0, offered: 0, declined: 0, notViewed: 0 };
      for (const seller of sellers) {
        if (seller.responseStatus === 'removed') continue;
        summary.matched += 1;
        if (seller.responseStatus === 'offered') summary.offered += 1;
        else if (seller.responseStatus === 'declined') summary.declined += 1;
        else if (seller.responseStatus === 'viewed') summary.viewed += 1;
        else summary.notViewed += 1;
      }
      return response.json({ responseDeadline: owned.rows[0].response_deadline, status: owned.rows[0].status, summary, sellers });
    } catch (error) {
      return next(error);
    }
  });
}
