import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { capabilities } from '../config/referenceData.js';
import { requireCapability } from '../services/permissions.js';
import { recordOrganizationEvent } from '../services/organizationAudit.js';
import { getSetting } from '../services/platformSettings.js';
import { containsContactDetails } from '../utils/contactDetails.js';
import { parseWith } from '../utils/validation.js';
import { requireCsrf } from './auth.routes.js';

// Public written reviews (P2). Text is attached to an existing booking rating and stays hidden until a
// platform admin publishes it. The whole feature is behind the written_reviews_enabled platform setting.
export const writtenReviewLimits = { commentMin: 20, commentMax: 2000, replyMin: 10, replyMax: 1000 };

const uuidSchema = z.uuid();
const commentSchema = z.object({
  comment: z.string().trim()
    .min(writtenReviewLimits.commentMin, `Write at least ${writtenReviewLimits.commentMin} characters.`)
    .max(writtenReviewLimits.commentMax, `Keep the review under ${writtenReviewLimits.commentMax} characters.`),
});
const replySchema = z.object({
  reply: z.string().trim()
    .min(writtenReviewLimits.replyMin, `Write at least ${writtenReviewLimits.replyMin} characters.`)
    .max(writtenReviewLimits.replyMax, `Keep the reply under ${writtenReviewLimits.replyMax} characters.`),
});
const decisionSchema = z.object({
  target: z.enum(['comment', 'reply'], { error: 'Choose the review or the reply.' }),
  decision: z.enum(['published', 'rejected'], { error: 'Decision must be published or rejected.' }),
  note: z.string().trim().max(500).optional().default(''),
}).refine((value) => value.decision !== 'rejected' || value.note.length >= 5, { message: 'Give a rejection reason of at least 5 characters.', path: ['note'] });
const queueStatuses = ['pending', 'published', 'rejected'];
const contactMessage = 'Remove emails, phone numbers and links. Reviews must not share contact details.';

// Reviewers stay anonymous: ratings are only ever shown as aggregates, so a review names the reviewer's business type only.
const reviewerLabels = { agency: 'Verified travel agency', dmc: 'Verified DMC', hotelier: 'Verified hotel' };

function fail(response, status, code, message) {
  return response.status(status).json({ error: { code, message } });
}

async function notify(db, organizationId, eventType, title, message, data) {
  await db.query(
    'INSERT INTO notifications (id, organization_id, event_type, title, message, data) VALUES ($1, $2, $3, $4, $5, $6)',
    [randomUUID(), organizationId, eventType, title, message, JSON.stringify(data)],
  );
}

export async function writtenReviewsEnabled(db) {
  return getSetting(db, 'written_reviews_enabled');
}

async function requireEnabled(pool, response) {
  if (await writtenReviewsEnabled(pool)) return true;
  fail(response, 404, 'WRITTEN_REVIEWS_DISABLED', 'Written reviews are not available yet.');
  return false;
}

async function loadBookingReviews(db, awardId, organizationId) {
  const booking = await db.query(
    `SELECT a.id, a.agency_organization_id, a.seller_organization_id, r.request_code,
            (a.status = 'booked' AND COALESCE(g.trip_end_date, r.travel_end_date)::date <= CURRENT_DATE) AS trip_complete
     FROM awards a JOIN marketplace_requests r ON r.id = a.request_id
     LEFT JOIN booking_guest_details g ON g.award_id = a.id
     WHERE a.id = $1 AND (a.agency_organization_id = $2 OR a.seller_organization_id = $2)`,
    [awardId, organizationId],
  );
  if (!booking.rowCount) return null;
  const reviews = await db.query('SELECT * FROM organization_reviews WHERE award_id = $1', [awardId]);
  return {
    booking: booking.rows[0],
    own: reviews.rows.find((row) => row.reviewer_organization_id === organizationId) ?? null,
    received: reviews.rows.find((row) => row.reviewee_organization_id === organizationId) ?? null,
  };
}

function editableUntil(row, editDays) {
  if (!row?.comment_submitted_at) return null;
  return new Date(new Date(row.comment_submitted_at).getTime() + editDays * 86400000);
}

function ownReviewDto(row, editDays) {
  if (!row?.comment) return null;
  const until = editableUntil(row, editDays);
  return {
    id: row.id,
    comment: row.comment,
    status: row.comment_status,
    submittedAt: row.comment_submitted_at,
    updatedAt: row.comment_updated_at,
    editableUntil: until,
    canEdit: until > new Date(),
    moderationNote: row.comment_status === 'rejected' ? row.comment_moderation_note : null,
    reply: row.comment_status === 'published' && row.reply_status === 'published' ? { text: row.reply, publishedAt: row.reply_moderated_at } : null,
  };
}

function receivedReviewDto(row) {
  if (row?.comment_status !== 'published') return null;
  return {
    id: row.id,
    rating: row.rating,
    comment: row.comment,
    publishedAt: row.comment_moderated_at,
    reply: row.reply ? {
      text: row.reply,
      status: row.reply_status,
      submittedAt: row.reply_submitted_at,
      moderationNote: row.reply_status === 'rejected' ? row.reply_moderation_note : null,
    } : null,
    canReply: !row.reply || row.reply_status === 'rejected',
  };
}

async function publishedReviews(db, organizationId) {
  const result = await db.query(
    `SELECT review.id, review.rating, review.comment, review.comment_moderated_at, review.reply, review.reply_status,
            review.reply_moderated_at, reviewer.business_type AS reviewer_business_type
     FROM organization_reviews review JOIN organizations reviewer ON reviewer.id = review.reviewer_organization_id
     WHERE review.reviewee_organization_id = $1 AND review.comment_status = 'published'
     ORDER BY review.comment_moderated_at DESC, review.id LIMIT 50`,
    [organizationId],
  );
  return result.rows.map((row) => ({
    id: row.id,
    rating: row.rating,
    comment: row.comment,
    reviewerLabel: reviewerLabels[row.reviewer_business_type] ?? 'Verified business',
    publishedAt: row.comment_moderated_at,
    reply: row.reply_status === 'published' ? { text: row.reply, publishedAt: row.reply_moderated_at } : null,
  }));
}

export function registerWrittenReviewRoutes(router, pool) {
  router.get('/bookings/:awardId/written-review', async (request, response, next) => {
    try {
      if (!(await writtenReviewsEnabled(pool))) return response.json({ enabled: false });
      const loaded = await loadBookingReviews(pool, request.params.awardId, request.auth.organization_id);
      if (!loaded) return fail(response, 404, 'BOOKING_NOT_FOUND', 'Booking was not found.');
      const editDays = await getSetting(pool, 'written_review_edit_days');
      const own = ownReviewDto(loaded.own, editDays);
      return response.json({
        enabled: true,
        editWindowDays: editDays,
        limits: writtenReviewLimits,
        hasRating: Boolean(loaded.own),
        canWrite: Boolean(loaded.booking.trip_complete && loaded.own && (!own || own.canEdit)),
        own,
        received: receivedReviewDto(loaded.received),
      });
    } catch (error) {
      return next(error);
    }
  });

  router.put('/bookings/:awardId/written-review', requireCapability(capabilities.bookingManage), async (request, response, next) => {
    const input = parseWith(commentSchema, request.body);
    if (input.error) return fail(response, 400, 'VALIDATION_ERROR', input.error);
    if (containsContactDetails(input.data.comment)) return fail(response, 400, 'CONTACT_DETAILS_NOT_ALLOWED', contactMessage);
    try {
      if (!(await requireEnabled(pool, response))) return undefined;
      const loaded = await loadBookingReviews(pool, request.params.awardId, request.auth.organization_id);
      if (!loaded) return fail(response, 404, 'BOOKING_NOT_FOUND', 'Booking was not found.');
      if (!loaded.booking.trip_complete) return fail(response, 409, 'RATING_NOT_YET_AVAILABLE', 'Reviews open after a confirmed booking has completed.');
      if (!loaded.own) return fail(response, 409, 'RATING_REQUIRED', 'Submit your star rating for this booking before writing a review.');
      const editDays = await getSetting(pool, 'written_review_edit_days');
      const updated = await pool.query(
        `UPDATE organization_reviews SET comment = $3, comment_status = 'pending',
                comment_submitted_at = COALESCE(comment_submitted_at, NOW()), comment_updated_at = NOW(),
                comment_moderated_by_user_id = NULL, comment_moderated_at = NULL, comment_moderation_note = NULL
         WHERE id = $1 AND reviewer_organization_id = $2
           AND (comment_submitted_at IS NULL OR comment_submitted_at + make_interval(days => $4::int) > NOW())
         RETURNING *`,
        [loaded.own.id, request.auth.organization_id, input.data.comment, editDays],
      );
      if (!updated.rowCount) return fail(response, 409, 'REVIEW_EDIT_WINDOW_CLOSED', `Written reviews can only be edited for ${editDays} days after they are first submitted.`);
      return response.json({ review: ownReviewDto(updated.rows[0], editDays) });
    } catch (error) {
      return next(error);
    }
  });

  router.put('/bookings/:awardId/written-review/reply', requireCapability(capabilities.bookingManage), async (request, response, next) => {
    const input = parseWith(replySchema, request.body);
    if (input.error) return fail(response, 400, 'VALIDATION_ERROR', input.error);
    if (containsContactDetails(input.data.reply)) return fail(response, 400, 'CONTACT_DETAILS_NOT_ALLOWED', contactMessage);
    try {
      if (!(await requireEnabled(pool, response))) return undefined;
      const loaded = await loadBookingReviews(pool, request.params.awardId, request.auth.organization_id);
      if (!loaded) return fail(response, 404, 'BOOKING_NOT_FOUND', 'Booking was not found.');
      if (loaded.received?.comment_status !== 'published') return fail(response, 404, 'REVIEW_NOT_FOUND', 'There is no published review of your organization for this booking.');
      const updated = await pool.query(
        `UPDATE organization_reviews SET reply = $3, reply_status = 'pending', reply_submitted_at = NOW(),
                reply_moderated_by_user_id = NULL, reply_moderated_at = NULL, reply_moderation_note = NULL
         WHERE id = $1 AND reviewee_organization_id = $2 AND comment_status = 'published'
           AND (reply IS NULL OR reply_status = 'rejected')
         RETURNING *`,
        [loaded.received.id, request.auth.organization_id, input.data.reply],
      );
      if (!updated.rowCount) return fail(response, 409, 'REPLY_ALREADY_SUBMITTED', 'You have already replied to this review.');
      return response.json({ review: receivedReviewDto(updated.rows[0]) });
    } catch (error) {
      return next(error);
    }
  });

  // Same audience rule as rating summaries: agencies see seller reviews, sellers see agency reviews.
  router.get('/organizations/:organizationId/reviews', async (request, response, next) => {
    if (!uuidSchema.safeParse(request.params.organizationId).success) return fail(response, 404, 'ORGANIZATION_NOT_FOUND', 'Organization was not found.');
    try {
      if (!(await writtenReviewsEnabled(pool))) return response.json({ enabled: false, reviews: [] });
      const target = await pool.query('SELECT business_type FROM organizations WHERE id = $1', [request.params.organizationId]);
      if (!target.rowCount) return fail(response, 404, 'ORGANIZATION_NOT_FOUND', 'Organization was not found.');
      const viewerIsAgency = request.auth.business_type === 'agency';
      const targetIsAgency = target.rows[0].business_type === 'agency';
      if (viewerIsAgency === targetIsAgency) return fail(response, 403, 'REVIEWS_FORBIDDEN', 'Reviews are shown to the other side of the marketplace only.');
      return response.json({ enabled: true, reviews: await publishedReviews(pool, request.params.organizationId) });
    } catch (error) {
      return next(error);
    }
  });

  // Sellers never receive the agency's organization id, so they read agency reviews through a request they were matched to.
  router.get('/requests/:requestId/agency-reviews', async (request, response, next) => {
    if (!uuidSchema.safeParse(request.params.requestId).success) return fail(response, 404, 'REQUEST_NOT_FOUND', 'Request was not found.');
    try {
      if (!(await writtenReviewsEnabled(pool))) return response.json({ enabled: false, reviews: [] });
      if (request.auth.business_type === 'agency') return fail(response, 403, 'REVIEWS_FORBIDDEN', 'Reviews are shown to the other side of the marketplace only.');
      const target = await pool.query(
        `SELECT r.agency_organization_id FROM marketplace_requests r JOIN request_targets t ON t.request_id = r.id
         WHERE r.id = $1 AND t.seller_organization_id = $2`,
        [request.params.requestId, request.auth.organization_id],
      );
      if (!target.rowCount) return fail(response, 404, 'REQUEST_NOT_FOUND', 'Request was not found.');
      return response.json({ enabled: true, reviews: await publishedReviews(pool, target.rows[0].agency_organization_id) });
    } catch (error) {
      return next(error);
    }
  });
}

export function registerWrittenReviewAdminRoutes(router, pool) {
  router.get('/written-reviews', async (request, response, next) => {
    const status = typeof request.query.status === 'string' && request.query.status ? request.query.status : 'pending';
    if (!queueStatuses.includes(status)) return fail(response, 400, 'VALIDATION_ERROR', 'Choose a supported review status.');
    try {
      const result = await pool.query(
        `SELECT review.*, reviewer.name AS reviewer_name, reviewee.name AS reviewee_name, r.request_code
         FROM organization_reviews review
         JOIN organizations reviewer ON reviewer.id = review.reviewer_organization_id
         JOIN organizations reviewee ON reviewee.id = review.reviewee_organization_id
         JOIN awards a ON a.id = review.award_id JOIN marketplace_requests r ON r.id = a.request_id
         WHERE review.comment_status = $1 OR review.reply_status = $1
         ORDER BY GREATEST(review.comment_updated_at, COALESCE(review.reply_submitted_at, review.comment_updated_at)) ASC LIMIT 200`,
        [status],
      );
      return response.json({
        enabled: await writtenReviewsEnabled(pool),
        reviews: result.rows.map((row) => ({
          id: row.id,
          awardId: row.award_id,
          requestCode: row.request_code,
          rating: row.rating,
          reviewerName: row.reviewer_name,
          revieweeName: row.reviewee_name,
          comment: row.comment,
          commentStatus: row.comment_status,
          commentUpdatedAt: row.comment_updated_at,
          commentModerationNote: row.comment_moderation_note,
          reply: row.reply,
          replyStatus: row.reply_status,
          replySubmittedAt: row.reply_submitted_at,
          replyModerationNote: row.reply_moderation_note,
        })),
      });
    } catch (error) {
      return next(error);
    }
  });

  // Publishing works from pending; rejecting also takes down published text (for example after a report).
  router.post('/written-reviews/:reviewId/decision', requireCsrf, async (request, response, next) => {
    if (!uuidSchema.safeParse(request.params.reviewId).success) return fail(response, 404, 'REVIEW_NOT_FOUND', 'Review was not found.');
    const input = parseWith(decisionSchema, request.body);
    if (input.error) return fail(response, 400, 'VALIDATION_ERROR', input.error);
    const { target, decision, note } = input.data;
    const allowedFrom = decision === 'published' ? ['pending'] : ['pending', 'published'];
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const sql = target === 'comment'
        ? `UPDATE organization_reviews SET comment_status = $2, comment_moderated_by_user_id = $3, comment_moderated_at = NOW(), comment_moderation_note = NULLIF($4, '')
           WHERE id = $1 AND comment_status = ANY($5::text[]) RETURNING *`
        : `UPDATE organization_reviews SET reply_status = $2, reply_moderated_by_user_id = $3, reply_moderated_at = NOW(), reply_moderation_note = NULLIF($4, '')
           WHERE id = $1 AND reply_status = ANY($5::text[]) AND comment_status = 'published' RETURNING *`;
      const updated = await client.query(sql, [request.params.reviewId, decision, request.auth.user_id, note, allowedFrom]);
      if (!updated.rowCount) {
        await client.query('ROLLBACK');
        return fail(response, 409, 'REVIEW_NOT_MODERATABLE', `No ${target === 'comment' ? 'review' : 'reply'} in a state that can be ${decision} was found.`);
      }
      const row = updated.rows[0];
      await recordOrganizationEvent(client, {
        organizationId: row.reviewee_organization_id,
        actorUserId: request.auth.user_id,
        action: `written_review.${target}_${decision}`,
        details: { reviewId: row.id, awardId: row.award_id, target, decision, note: note || null },
      });
      const authorOrganizationId = target === 'comment' ? row.reviewer_organization_id : row.reviewee_organization_id;
      const label = target === 'comment' ? 'review' : 'reply';
      await notify(client, authorOrganizationId, 'written_review_moderated', `Your ${label} was ${decision}`,
        decision === 'published' ? `Your written ${label} is now visible.` : `Your written ${label} was not published.${note ? ` Reason: ${note}` : ''}`,
        { awardId: row.award_id, reviewId: row.id, target, decision });
      if (target === 'comment' && decision === 'published') {
        await notify(client, row.reviewee_organization_id, 'written_review_published', 'A written review was published', 'A written review of your organization is now visible. You can reply once from the booking.', { awardId: row.award_id, reviewId: row.id });
      }
      await client.query('COMMIT');
      return response.json({ review: { id: row.id, commentStatus: row.comment_status, replyStatus: row.reply_status } });
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      return next(error);
    } finally {
      client.release();
    }
  });
}
