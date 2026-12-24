import { randomUUID } from 'node:crypto';

export function fail(response, status, code, message) {
  return response.status(status).json({ error: { code, message } });
}

export async function notify(pool, organizationId, eventType, title, message, data) {
  await pool.query(
    'INSERT INTO notifications (id, organization_id, event_type, title, message, data) VALUES ($1, $2, $3, $4, $5, $6)',
    [randomUUID(), organizationId, eventType, title, message, JSON.stringify(data)],
  );
}
