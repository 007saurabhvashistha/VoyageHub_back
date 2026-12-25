import { randomUUID } from 'node:crypto';
import { requireCapability } from '../../services/permissions.js';
import { capabilities } from '../../config/referenceData.js';
import { parseWith } from '../../utils/validation.js';
import { fail } from './shared.js';
import { listWindow, pageRows, windowedQuery } from '../../utils/pagination.js';
import { requestTemplateSchema } from './schemas.js';
import { uuidPattern } from '../../services/marketplaceRequests.js';
import { config } from '../../config/index.js';

// Agency request templates.
export function registerRequestTemplateRoutes(router, { pool, writeLimiter }) {
  router.get('/request-templates', async (request, response, next) => {
    if (request.auth.business_type !== 'agency') return fail(response, 403, 'ROLE_FORBIDDEN', 'Only travel agencies can access request templates.');
    try {
      const window = listWindow(request.query);
      const result = await pool.query(...windowedQuery(
        'SELECT id, name, payload, created_at, updated_at FROM agency_request_templates WHERE organization_id = $1 ORDER BY name, id',
        [request.auth.organization_id],
        window,
      ));
      return response.json({ templates: pageRows(response, result.rows, window).map((row) => ({ id: row.id, name: row.name, payload: row.payload, createdAt: row.created_at, updatedAt: row.updated_at })) });
    } catch (error) {
      return next(error);
    }
  });

  router.post('/request-templates', requireCapability(capabilities.requestWrite), writeLimiter, async (request, response, next) => {
    if (request.auth.business_type !== 'agency') return fail(response, 403, 'ROLE_FORBIDDEN', 'Only travel agencies can save request templates.');
    const input = parseWith(requestTemplateSchema, request.body);
    if (input.error) return fail(response, 400, 'VALIDATION_ERROR', input.error);
    try {
      const count = await pool.query('SELECT COUNT(*)::int AS total FROM agency_request_templates WHERE organization_id = $1', [request.auth.organization_id]);
      if (count.rows[0].total >= config.marketplaceCaps.requestTemplates) {
        return fail(response, 409, 'REQUEST_TEMPLATE_LIMIT_REACHED', `Your organization can save up to ${config.marketplaceCaps.requestTemplates} request templates. Delete one before saving another.`);
      }
      const exists = await pool.query(
        'SELECT 1 FROM agency_request_templates WHERE organization_id = $1 AND LOWER(name) = LOWER($2)',
        [request.auth.organization_id, input.data.name],
      );
      if (exists.rowCount) return fail(response, 409, 'REQUEST_TEMPLATE_NAME_EXISTS', 'A template with this name already exists.');
      const source = await pool.query(
        `SELECT r.* FROM marketplace_requests r
         WHERE r.id = $1 AND r.agency_organization_id = $2`,
        [input.data.source_request_id, request.auth.organization_id],
      );
      if (!source.rowCount) return fail(response, 404, 'REQUEST_NOT_FOUND', 'Request was not found.');
      const stops = await pool.query(
        `SELECT d.name, rd.nights FROM request_destinations rd
         JOIN destinations d ON d.id = rd.destination_id
         WHERE rd.request_id = $1 ORDER BY rd.sequence`,
        [source.rows[0].id],
      );
      const row = source.rows[0];
      const payload = {
        requirement_type: row.requirement_type,
        destinations: stops.rows.map((stop) => ({ name: stop.name, nights: stop.nights })),
        date_mode: row.travel_month ? 'month' : 'exact',
        travel_start_date: null,
        travel_end_date: null,
        travel_month: null,
        nights: row.nights,
        adults: row.adults,
        children: row.children,
        infants: row.infants,
        child_ages: row.child_ages ?? [],
        special_requests: row.special_requests,
        group_type: row.group_type,
        hotel_category: row.hotel_category,
        room_count: row.room_count,
        meal_plan: row.meal_plan,
        services: row.services,
        budget_min_minor: row.budget_min_minor == null ? null : Number(row.budget_min_minor),
        budget_max_minor: row.budget_max_minor == null ? null : Number(row.budget_max_minor),
        budget_currency: row.budget_currency,
      };
      const result = await pool.query(
        `INSERT INTO agency_request_templates (id, organization_id, name, payload)
         VALUES ($1, $2, $3, $4) RETURNING id, name, payload, created_at, updated_at`,
        [randomUUID(), request.auth.organization_id, input.data.name, JSON.stringify(payload)],
      );
      const template = result.rows[0];
      return response.status(201).json({ template: { id: template.id, name: template.name, payload: template.payload, createdAt: template.created_at, updatedAt: template.updated_at } });
    } catch (error) {
      return next(error);
    }
  });

  router.delete('/request-templates/:templateId', requireCapability(capabilities.requestWrite), async (request, response, next) => {
    if (request.auth.business_type !== 'agency') return fail(response, 403, 'ROLE_FORBIDDEN', 'Only travel agencies can delete request templates.');
    if (!uuidPattern.test(request.params.templateId)) return fail(response, 404, 'REQUEST_TEMPLATE_NOT_FOUND', 'Template was not found.');
    try {
      const result = await pool.query(
        'DELETE FROM agency_request_templates WHERE id = $1 AND organization_id = $2',
        [request.params.templateId, request.auth.organization_id],
      );
      if (!result.rowCount) return fail(response, 404, 'REQUEST_TEMPLATE_NOT_FOUND', 'Template was not found.');
      return response.status(204).end();
    } catch (error) {
      return next(error);
    }
  });
}
