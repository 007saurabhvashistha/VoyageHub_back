import { randomUUID } from 'node:crypto';
import { requireCapability } from '../../services/permissions.js';
import { config } from '../../config/index.js';
import { capabilities } from '../../config/referenceData.js';
import { parseWith } from '../../utils/validation.js';
import { declineSchema, listNegotiations, negotiationDto, negotiationSchema } from '../../services/offerNegotiations.js';
import { fail, notify } from './shared.js';
import { uuidPattern } from '../../services/marketplaceRequests.js';
import { offerDto, loadOfferParts, recordOfferRevision, requestFactsOf } from '../../services/marketplaceOffers.js';

// Offer negotiations and seller offer withdrawal.
export function registerNegotiationRoutes(router, { pool }) {
  router.get('/offers/:offerId/negotiations', async (request, response, next) => {
    if (!uuidPattern.test(request.params.offerId)) return fail(response, 404, 'OFFER_NOT_FOUND', 'Offer was not found.');
    try {
      const owner = await pool.query(
        `SELECT f.seller_organization_id, r.agency_organization_id FROM offers f
         JOIN marketplace_requests r ON r.id = f.request_id WHERE f.id = $1`,
        [request.params.offerId],
      );
      const parties = owner.rows[0];
      if (!parties || ![parties.seller_organization_id, parties.agency_organization_id].includes(request.auth.organization_id)) return fail(response, 404, 'OFFER_NOT_FOUND', 'Offer was not found.');
      return response.json({ negotiations: await listNegotiations(pool, request.params.offerId) });
    } catch (error) {
      return next(error);
    }
  });

  router.post('/offers/:offerId/negotiations', requireCapability(capabilities.requestWrite), async (request, response, next) => {
    if (request.auth.business_type !== 'agency') return fail(response, 403, 'ROLE_FORBIDDEN', 'Only the requesting agency can ask for a revision or send a counter-offer.');
    if (!uuidPattern.test(request.params.offerId)) return fail(response, 404, 'OFFER_NOT_FOUND', 'Offer was not found.');
    const input = parseWith(negotiationSchema, request.body);
    if (input.error) return fail(response, 400, 'VALIDATION_ERROR', input.error);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const reject = async (status, code, message) => {
        await client.query('ROLLBACK');
        return fail(response, status, code, message);
      };
      const current = await client.query(
        `SELECT f.id, f.status, f.seller_organization_id, f.request_id, r.status AS request_status, r.request_code, r.destination,
                (SELECT COUNT(*)::int FROM offer_negotiations n WHERE n.offer_id = f.id) AS rounds,
                EXISTS (SELECT 1 FROM offer_negotiations n WHERE n.offer_id = f.id AND n.status = 'open') AS has_open
         FROM offers f JOIN marketplace_requests r ON r.id = f.request_id
         WHERE f.id = $1 AND r.agency_organization_id = $2 FOR UPDATE OF f`,
        [request.params.offerId, request.auth.organization_id],
      );
      const offer = current.rows[0];
      if (!offer) return reject(404, 'OFFER_NOT_FOUND', 'Offer was not found.');
      if (!['submitted', 'shortlisted'].includes(offer.status) || !['open', 'closed'].includes(offer.request_status)) return reject(409, 'OFFER_NOT_NEGOTIABLE', 'Only active offers on an undecided request can be negotiated.');
      if (offer.has_open) return reject(409, 'NEGOTIATION_ALREADY_OPEN', 'Wait for the seller to answer your last request, or withdraw it first.');
      if (offer.rounds >= config.maxNegotiationRoundsPerOffer) return reject(409, 'NEGOTIATION_LIMIT_REACHED', `An offer can be negotiated at most ${config.maxNegotiationRoundsPerOffer} times.`);
      const { kind, message, counter_price_minor: counterPriceMinor, offer_option_id: optionId } = input.data;
      const option = optionId ? await client.query('SELECT label FROM offer_options WHERE id = $1 AND offer_id = $2', [optionId, offer.id]) : null;
      if (option && !option.rowCount) return reject(404, 'OPTION_NOT_AVAILABLE', 'This option is no longer part of the offer. Reload the offers and choose again.');
      const created = await client.query(
        `INSERT INTO offer_negotiations (id, offer_id, offer_option_id, option_label, kind, message, counter_price_minor, requested_by_user_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
        [randomUUID(), offer.id, optionId, option?.rows[0].label ?? null, kind, message, counterPriceMinor, request.auth.user_id],
      );
      const counter = kind === 'counter_offer';
      await notify(client, offer.seller_organization_id, counter ? 'offer_counter_received' : 'offer_revision_requested', counter ? 'Agency sent a counter-offer' : 'Agency asked for a revised offer', `${offer.request_code} / ${offer.destination}${message ? ` / ${message}` : ''}`, { requestId: offer.request_id, requestCode: offer.request_code, offerId: offer.id, negotiationId: created.rows[0].id });
      await client.query('COMMIT');
      const [negotiation] = (await listNegotiations(client, offer.id)).filter((item) => item.id === created.rows[0].id);
      return response.status(201).json({ negotiation });
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      if (error.code === '23505') return fail(response, 409, 'NEGOTIATION_ALREADY_OPEN', 'Wait for the seller to answer your last request, or withdraw it first.');
      return next(error);
    } finally {
      client.release();
    }
  });

  router.post('/negotiations/:negotiationId/withdraw', requireCapability(capabilities.requestWrite), async (request, response, next) => {
    if (request.auth.business_type !== 'agency') return fail(response, 403, 'ROLE_FORBIDDEN', 'Only the requesting agency can withdraw its request.');
    if (!uuidPattern.test(request.params.negotiationId)) return fail(response, 404, 'NEGOTIATION_NOT_OPEN', 'This open negotiation was not found.');
    try {
      const result = await pool.query(
        `UPDATE offer_negotiations n SET status = 'withdrawn', responded_at = NOW()
         FROM offers f JOIN marketplace_requests r ON r.id = f.request_id
         WHERE n.id = $1 AND n.offer_id = f.id AND r.agency_organization_id = $2 AND n.status = 'open'
         RETURNING n.*, f.currency, f.offer_kind`,
        [request.params.negotiationId, request.auth.organization_id],
      );
      if (!result.rowCount) return fail(response, 404, 'NEGOTIATION_NOT_OPEN', 'This open negotiation was not found.');
      return response.json({ negotiation: negotiationDto(result.rows[0]) });
    } catch (error) {
      return next(error);
    }
  });

  // Seller answers: accept a counter price as-is, or decline with a reason. Revising the offer answers either kind.
  const answerNegotiation = (accepting) => async (request, response, next) => {
    if (!['dmc', 'hotelier'].includes(request.auth.business_type)) return fail(response, 403, 'ROLE_FORBIDDEN', 'Only the seller can answer a negotiation.');
    if (!uuidPattern.test(request.params.negotiationId)) return fail(response, 404, 'NEGOTIATION_NOT_FOUND', 'Negotiation was not found.');
    const decline = accepting ? null : parseWith(declineSchema, request.body);
    if (decline?.error) return fail(response, 400, 'VALIDATION_ERROR', decline.error);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const reject = async (status, code, message) => {
        await client.query('ROLLBACK');
        return fail(response, status, code, message);
      };
      const current = await client.query(
        `SELECT n.id AS negotiation_id, n.kind, n.status AS negotiation_status, n.offer_option_id, n.counter_price_minor,
                f.*, r.status AS request_status, r.agency_organization_id, r.request_code, r.destination,
                r.adults, r.children, r.nights, r.room_count AS request_room_count, r.trip_version
         FROM offer_negotiations n JOIN offers f ON f.id = n.offer_id JOIN marketplace_requests r ON r.id = f.request_id
         WHERE n.id = $1 AND f.seller_organization_id = $2 FOR UPDATE OF n, f`,
        [request.params.negotiationId, request.auth.organization_id],
      );
      const row = current.rows[0];
      if (!row) return reject(404, 'NEGOTIATION_NOT_FOUND', 'Negotiation was not found.');
      if (row.negotiation_status !== 'open') return reject(409, 'NEGOTIATION_NOT_OPEN', 'This negotiation was already answered or withdrawn.');
      if (!['submitted', 'shortlisted'].includes(row.status) || !['open', 'closed'].includes(row.request_status)) return reject(409, 'OFFER_NOT_NEGOTIABLE', 'This offer can no longer change.');
      const summary = `${row.request_code} / ${request.auth.organization_name}`;
      const eventData = { requestId: row.request_id, requestCode: row.request_code, offerId: row.id, negotiationId: row.negotiation_id };

      if (!accepting) {
        await client.query("UPDATE offer_negotiations SET status = 'declined', response_note = $2, responded_by_user_id = $3, responded_at = NOW() WHERE id = $1", [row.negotiation_id, decline.data.note, request.auth.user_id]);
        await notify(client, row.agency_organization_id, 'offer_negotiation_declined', row.kind === 'counter_offer' ? 'Seller declined your counter-offer' : 'Seller declined your revision request', `${summary} / Reason: ${decline.data.note}`, eventData);
        await client.query('COMMIT');
        return response.json({ negotiation: (await listNegotiations(client, row.id)).find((item) => item.id === row.negotiation_id) });
      }

      if (row.kind !== 'counter_offer') return reject(409, 'NEGOTIATION_NOT_COUNTER', 'Answer a revision request by revising your offer.');
      if (new Date(row.validity_until) <= new Date()) return reject(409, 'OFFER_EXPIRED', 'This offer is no longer valid. Revise it with a new validity date instead.');
      const priceColumn = row.offer_kind === 'hotel_room' ? 'rate_per_night_minor' : 'total_minor';
      if (!row.offer_option_id && row.offer_kind === 'land_package') {
        const lines = await client.query('SELECT 1 FROM offer_line_items WHERE offer_id = $1 LIMIT 1', [row.id]);
        if (lines.rowCount) return reject(409, 'COUNTER_NEEDS_REVISION', 'Your offer has a price breakdown. Revise the offer so the line items add up to the counter price.');
      }
      await recordOfferRevision(client, row, requestFactsOf(row));
      if (row.offer_option_id) {
        await client.query(`UPDATE offer_options SET ${priceColumn} = $2 WHERE id = $1`, [row.offer_option_id, row.counter_price_minor]);
        await client.query('UPDATE offers SET updated_at = NOW() WHERE id = $1', [row.id]);
      } else {
        await client.query(`UPDATE offers SET ${priceColumn} = $2, updated_at = NOW() WHERE id = $1`, [row.id, row.counter_price_minor]);
      }
      await client.query("UPDATE offer_negotiations SET status = 'accepted', responded_by_user_id = $2, responded_at = NOW() WHERE id = $1", [row.negotiation_id, request.auth.user_id]);
      await notify(client, row.agency_organization_id, 'offer_counter_accepted', 'Seller accepted your counter-offer', summary, eventData);
      const updated = await client.query('SELECT * FROM offers WHERE id = $1', [row.id]);
      const parts = await loadOfferParts(client, [row.id]);
      await client.query('COMMIT');
      return response.json({ offer: offerDto(updated.rows[0], { ...parts(row.id), request: requestFactsOf(row) }) });
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      return next(error);
    } finally {
      client.release();
    }
  };
  router.post('/negotiations/:negotiationId/accept', requireCapability(capabilities.offerWrite), answerNegotiation(true));
  router.post('/negotiations/:negotiationId/decline', requireCapability(capabilities.offerWrite), answerNegotiation(false));

  router.post('/offers/:offerId/withdraw', requireCapability(capabilities.offerWrite), async (request, response, next) => {
    if (!['dmc', 'hotelier'].includes(request.auth.business_type)) return fail(response, 403, 'ROLE_FORBIDDEN', 'Only the seller can withdraw its offer.');
    try {
      const result = await pool.query(
        `WITH withdrawn AS (
           UPDATE offers f SET status = 'withdrawn', updated_at = NOW()
           FROM marketplace_requests r WHERE f.id = $1 AND f.request_id = r.id
             AND f.seller_organization_id = $2 AND r.status = 'open' AND f.status IN ('submitted', 'shortlisted')
           RETURNING f.id, f.request_id, r.agency_organization_id, r.request_code, r.destination
         ), closed AS (
           UPDATE offer_negotiations SET status = 'closed', responded_at = NOW()
           WHERE status = 'open' AND offer_id IN (SELECT id FROM withdrawn)
         ), audited AS (
           -- Same statement as the withdrawal, so the audit row and the status change commit together.
           INSERT INTO organization_audit_events (id, organization_id, actor_user_id, action, details)
           SELECT gen_random_uuid(), $2, $3, 'offer.withdrawn',
                  jsonb_build_object('offerId', id, 'requestId', request_id, 'requestCode', request_code)
           FROM withdrawn
         )
         SELECT * FROM withdrawn`,
        [request.params.offerId, request.auth.organization_id, request.auth.user_id],
      );
      if (!result.rowCount) return fail(response, 404, 'OFFER_NOT_WITHDRAWABLE', 'Active offer was not found.');
      await notify(pool, result.rows[0].agency_organization_id, 'offer_withdrawn', 'Seller withdrew an offer', `${result.rows[0].request_code} / ${result.rows[0].destination}`, { offerId: result.rows[0].id, requestId: result.rows[0].request_id, requestCode: result.rows[0].request_code });
      return response.json({ offerId: result.rows[0].id, requestId: result.rows[0].request_id, status: 'withdrawn' });
    } catch (error) {
      return next(error);
    }
  });
}
