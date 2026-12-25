import { randomUUID } from 'node:crypto';
import { requireCapability } from '../../services/permissions.js';
import { capabilities } from '../../config/referenceData.js';
import { contactDetailsPattern } from '../../utils/contactDetails.js';
import { findConversation } from '../../services/requestConversations.js';
import { loadAttachments } from '../../services/marketplaceAttachments.js';
import { fail, notify } from './shared.js';

// Request conversations between agency and sellers.
export function registerRequestMessageRoutes(router, { pool, messageLimiter }) {
  router.get('/requests/:requestId/messages', async (request, response, next) => {
    const sellerOrganizationId = request.auth.business_type === 'agency'
      ? request.query.seller_organization_id
      : request.auth.organization_id;
    if (!/^[0-9a-f-]{36}$/i.test(sellerOrganizationId ?? '')) return fail(response, 400, 'VALIDATION_ERROR', 'Choose a matched seller conversation.');
    try {
      const participant = await findConversation(pool, { requestId: request.params.requestId, sellerOrganizationId, organizationId: request.auth.organization_id });
      if (!participant) return fail(response, 404, 'CONVERSATION_NOT_FOUND', 'This request conversation is not available to your organization.');
      const limit = Number(request.query.limit ?? 100);
      const offset = Number(request.query.offset ?? 0);
      if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isInteger(offset) || offset < 0 || offset > 10000) return fail(response, 400, 'VALIDATION_ERROR', 'Choose valid message pagination values.');
      const { peerOrganizationId } = participant;
      const [count, messages] = await Promise.all([
        pool.query(
          `SELECT COUNT(*) AS total FROM request_messages
           WHERE request_id = $1 AND ((sender_organization_id = $2 AND recipient_organization_id = $3)
             OR (sender_organization_id = $3 AND recipient_organization_id = $2))`,
          [request.params.requestId, request.auth.organization_id, peerOrganizationId],
        ),
        pool.query(
          `SELECT * FROM (
             SELECT m.id, m.sender_organization_id, sender.name AS sender_name, m.body, m.created_at
             FROM request_messages m JOIN organizations sender ON sender.id = m.sender_organization_id
             WHERE m.request_id = $1 AND ((m.sender_organization_id = $2 AND m.recipient_organization_id = $3)
               OR (m.sender_organization_id = $3 AND m.recipient_organization_id = $2))
             ORDER BY m.created_at DESC, m.id DESC LIMIT $4 OFFSET $5
           ) thread ORDER BY created_at ASC, id ASC`,
          [request.params.requestId, request.auth.organization_id, peerOrganizationId, limit, offset],
        ),
      ]);
      const attachments = await loadAttachments(pool, 'message', messages.rows.map((message) => message.id));
      return response.json({
        requestCode: participant.request_code,
        peerName: participant.peerName,
        messages: messages.rows.map((message) => ({ id: message.id, senderName: message.sender_name, body: message.body, createdAt: message.created_at, isMine: message.sender_organization_id === request.auth.organization_id, attachments: attachments.get(message.id) ?? [] })),
        pagination: { limit, offset, total: Number(count.rows[0].total) },
      });
    } catch (error) {
      return next(error);
    }
  });

  router.post('/requests/:requestId/messages', requireCapability(capabilities.messageWrite), messageLimiter, async (request, response, next) => {
    const sellerOrganizationId = request.auth.business_type === 'agency'
      ? request.body?.seller_organization_id
      : request.auth.organization_id;
    const body = typeof request.body?.body === 'string' ? request.body.body.trim() : '';
    if (!/^[0-9a-f-]{36}$/i.test(sellerOrganizationId ?? '')) return fail(response, 400, 'VALIDATION_ERROR', 'Choose a matched seller conversation.');
    if (!body || body.length > 4000) return fail(response, 400, 'VALIDATION_ERROR', 'Messages must be between 1 and 4000 characters.');
    if (contactDetailsPattern.test(body)) return fail(response, 400, 'CONTACT_DETAILS_NOT_ALLOWED', 'Remove contact details and external links before sending this marketplace message.');

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const participant = await findConversation(client, { requestId: request.params.requestId, sellerOrganizationId, organizationId: request.auth.organization_id, lock: true });
      if (!participant) {
        await client.query('ROLLBACK');
        return fail(response, 404, 'CONVERSATION_NOT_FOUND', 'This request conversation is not available to your organization.');
      }
      const recipientOrganizationId = participant.peerOrganizationId;
      const messageId = randomUUID();
      await client.query(
        `INSERT INTO request_messages (id, request_id, sender_organization_id, recipient_organization_id, sender_user_id, body)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [messageId, request.params.requestId, request.auth.organization_id, recipientOrganizationId, request.auth.user_id, body],
      );
      const senderName = participant.callerName;
      await notify(client, recipientOrganizationId, 'request_message', 'New marketplace message', `${participant.request_code} / New message from ${senderName}`, { requestId: request.params.requestId, requestCode: participant.request_code, messageId });
      await client.query('COMMIT');
      return response.status(201).json({ message: { id: messageId, requestId: request.params.requestId, senderName, body, createdAt: new Date().toISOString(), isMine: true, attachments: [] } });
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      return next(error);
    } finally {
      client.release();
    }
  });
}
