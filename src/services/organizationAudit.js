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

// Failed sign-ins are recorded only for existing accounts (an unknown email has no organization trail) and at
// most once per account and organization per minute, so a password-guessing run spread across many IPs cannot
// flood the audit log; the login rate limiter still caps attempts per client. No email or password is stored.
export async function recordSignInFailure(client, { userId, organizationId, reason }) {
  await client.query(
    `INSERT INTO organization_audit_events (id, organization_id, actor_user_id, action, target_user_id, details)
     SELECT $1, $2, NULL, 'auth.sign_in_failed', $3, $4::jsonb
     WHERE NOT EXISTS (
       SELECT 1 FROM organization_audit_events
       WHERE organization_id = $2 AND target_user_id = $3 AND action = 'auth.sign_in_failed'
         AND created_at > NOW() - INTERVAL '1 minute'
     )`,
    [randomUUID(), organizationId, userId, JSON.stringify({ reason })],
  );
}
