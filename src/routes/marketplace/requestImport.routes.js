import multer from 'multer';
import { requireCapability } from '../../services/permissions.js';
import { capabilities } from '../../config/referenceData.js';
import { parseWith } from '../../utils/validation.js';
import { recordOrganizationEvent } from '../../services/organizationAudit.js';
import { fail } from './shared.js';
import {
  MAX_IMPORT_FILE_BYTES, MAX_IMPORT_ROWS, importModeSchema, importTemplateColumns, importTotals,
  insertImportedDrafts, parseImportCsv, previewRequestImport, publicImportRow,
} from '../../services/requestImport.js';

const csvUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_IMPORT_FILE_BYTES, files: 1 } }).single('file');

// CRM import for agencies: preview a CSV of leads, then import the valid rows as drafts.
export function registerRequestImportRoutes(router, { pool }) {
  router.get('/requests/import/template', (request, response) => {
    if (request.auth.business_type !== 'agency') return fail(response, 403, 'ROLE_FORBIDDEN', 'Only travel agencies can import requests.');
    return response.json({ columns: importTemplateColumns, maxRows: MAX_IMPORT_ROWS, maxFileBytes: MAX_IMPORT_FILE_BYTES });
  });

  router.post('/requests/import', requireCapability(capabilities.requestWrite), (request, response, next) => csvUpload(request, response, async (uploadError) => {
    if (request.auth.business_type !== 'agency') return fail(response, 403, 'ROLE_FORBIDDEN', 'Only travel agencies can import requests.');
    if (uploadError) return fail(response, 400, 'VALIDATION_ERROR', `Upload one CSV file of up to ${Math.round(MAX_IMPORT_FILE_BYTES / 1024)} KB.`);
    if (!request.file) return fail(response, 400, 'VALIDATION_ERROR', 'Choose a CSV file to import.');
    const mode = parseWith(importModeSchema, request.body?.mode ?? 'preview');
    if (mode.error) return fail(response, 400, 'VALIDATION_ERROR', mode.error);
    const parsed = parseImportCsv(request.file.buffer.toString('utf8'));
    if (parsed.error) return fail(response, 400, 'VALIDATION_ERROR', parsed.error);
    const organizationId = request.auth.organization_id;
    try {
      if (mode.data === 'preview') {
        const rows = await previewRequestImport(pool, organizationId, parsed.records);
        return response.json({ rows: rows.map(publicImportRow), totals: importTotals(rows) });
      }
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        // One import per agency at a time, so two uploads of the same CRM export cannot both pass the duplicate check.
        await client.query('SELECT id FROM organizations WHERE id = $1 FOR UPDATE', [organizationId]);
        const rows = await previewRequestImport(client, organizationId, parsed.records);
        const totals = importTotals(rows);
        if (totals.invalid) {
          await client.query('ROLLBACK');
          return fail(response, 422, 'IMPORT_HAS_INVALID_ROWS', `${totals.invalid} row(s) need fixing before anything is imported. Preview the file to see them.`);
        }
        if (!totals.ready) {
          await client.query('ROLLBACK');
          return fail(response, 409, 'IMPORT_NOTHING_NEW', 'Every lead in this file was already imported.');
        }
        const created = await insertImportedDrafts(client, organizationId, rows);
        await recordOrganizationEvent(client, {
          organizationId,
          actorUserId: request.auth.user_id,
          action: 'request.imported',
          details: { created: created.length, duplicates: totals.duplicates, filename: request.file.originalname?.slice(0, 200) ?? null },
        });
        await client.query('COMMIT');
        return response.status(201).json({ created, totals: { ...totals, imported: created.length }, rows: rows.map(publicImportRow) });
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        if (error.code === '23505') return fail(response, 409, 'IMPORT_DUPLICATE_REFERENCE', 'Some of these leads were imported at the same time. Preview the file again.');
        throw error;
      } finally {
        client.release();
      }
    } catch (error) {
      return next(error);
    }
  }));
}
