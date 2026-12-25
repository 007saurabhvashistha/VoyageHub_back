import { randomUUID } from 'node:crypto';
import { containsContactDetails } from '../../utils/contactDetails.js';
import { parseWith } from '../../utils/validation.js';
import { fail } from './shared.js';
import { reportSchema } from './schemas.js';

// Content reports.
export function registerReportRoutes(router, { pool, reportLimiter }) {
  router.post('/reports', reportLimiter, async (request, response, next) => {
    const input = parseWith(reportSchema, request.body);
    if (input.error) return fail(response, 400, 'VALIDATION_ERROR', input.error);
    const { target_type: targetType, target_id: targetId, category, details } = input.data;
    if (containsContactDetails(details)) return fail(response, 400, 'CONTACT_DETAILS_NOT_ALLOWED', 'Describe the problem without contact details or links; operations can see the reported item.');
    const me = request.auth.organization_id;
    const targetQueries = {
      request: [`SELECT r.agency_organization_id AS target_organization_id FROM request_targets t
        JOIN marketplace_requests r ON r.id = t.request_id WHERE r.id = $1 AND t.seller_organization_id = $2`, [targetId, me]],
      offer: [`SELECT f.seller_organization_id AS target_organization_id FROM offers f
        JOIN marketplace_requests r ON r.id = f.request_id WHERE f.id = $1 AND r.agency_organization_id = $2`, [targetId, me]],
      message: ['SELECT sender_organization_id AS target_organization_id FROM request_messages WHERE id = $1 AND recipient_organization_id = $2', [targetId, me]],
      organization: [`SELECT $1::uuid AS target_organization_id WHERE $1::uuid <> $2::uuid AND EXISTS (
        SELECT 1 FROM request_targets t JOIN marketplace_requests r ON r.id = t.request_id
        WHERE (r.agency_organization_id = $2 AND t.seller_organization_id = $1) OR (r.agency_organization_id = $1 AND t.seller_organization_id = $2))`, [targetId, me]],
      // Only the reviewed organization can report a written review, and only once it is published.
      review: [`SELECT reviewer_organization_id AS target_organization_id FROM organization_reviews
        WHERE id = $1 AND reviewee_organization_id = $2 AND comment_status = 'published'`, [targetId, me]],
    };
    try {
      const [sql, params] = targetQueries[targetType];
      const target = await pool.query(sql, params);
      if (!target.rowCount) return fail(response, 404, 'REPORT_TARGET_NOT_FOUND', 'You can only report items your organization has taken part in.');
      const created = await pool.query(
        `INSERT INTO abuse_reports (id, reporter_organization_id, reporter_user_id, target_type, target_id, target_organization_id, category, details)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id, status, created_at`,
        [randomUUID(), me, request.auth.user_id, targetType, targetId, target.rows[0].target_organization_id, category, details],
      );
      return response.status(201).json({ report: { id: created.rows[0].id, status: created.rows[0].status, createdAt: created.rows[0].created_at } });
    } catch (error) {
      if (error.code === '23505') return fail(response, 409, 'REPORT_ALREADY_OPEN', 'Your organization already has an open report for this item.');
      return next(error);
    }
  });
}
