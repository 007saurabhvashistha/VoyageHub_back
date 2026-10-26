import { randomUUID } from 'node:crypto';

export async function recordOrganizationEvent(client, { organizationId, actorUserId, action, targetUserId = null, details = {} }) {
  await client.query(
    `INSERT INTO organization_audit_events (id, organization_id, actor_user_id, action, target_user_id, details)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [randomUUID(), organizationId, actorUserId, action, targetUserId, JSON.stringify(details)],
  );
}

// Account-level security events (MFA, sessions, password) affect every organization the user belongs to,
// so they are recorded once per membership for each organization's audit trail.
export async function recordUserSecurityEvent(client, { userId, actorUserId = userId, action, details = {} }) {
  await client.query(
    `INSERT INTO organization_audit_events (id, organization_id, actor_user_id, action, target_user_id, details)
     SELECT gen_random_uuid(), membership.organization_id, $2, $3, $1, $4::jsonb
     FROM organization_memberships membership WHERE membership.user_id = $1`,
    [userId, actorUserId, action, JSON.stringify(details)],
  );
}
