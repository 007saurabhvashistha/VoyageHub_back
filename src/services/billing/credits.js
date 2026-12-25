import { randomUUID } from 'node:crypto';

export class BillingError extends Error {
  constructor(status, code, message, details = undefined) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export async function withTransaction(pool, work) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export async function creditBalance(db, organizationId) {
  const result = await db.query('SELECT balance FROM billing_credit_accounts WHERE organization_id = $1', [organizationId]);
  return Number(result.rows[0]?.balance ?? 0);
}

// Appends one signed ledger entry and moves the cached balance in the caller's transaction. The account row is
// locked first, so concurrent spends queue up and each sees the balance left by the previous one; the CHECK
// constraint on the balance is the last line of defence. An idempotency key makes retries return the first entry.
export async function changeCredits(client, {
  organizationId, amount, reason, referenceType = null, referenceId = null, paymentId = null,
  actorUserId = null, note = null, idempotencyKey = null, clampToBalance = false,
}) {
  if (!Number.isSafeInteger(amount) || amount === 0) throw new BillingError(400, 'VALIDATION_ERROR', 'Credit changes must be a non-zero whole number.');
  await client.query('INSERT INTO billing_credit_accounts (organization_id) VALUES ($1) ON CONFLICT (organization_id) DO NOTHING', [organizationId]);
  const account = await client.query('SELECT balance FROM billing_credit_accounts WHERE organization_id = $1 FOR UPDATE', [organizationId]);
  if (idempotencyKey) {
    const existing = await client.query('SELECT * FROM billing_credit_ledger WHERE idempotency_key = $1', [idempotencyKey]);
    if (existing.rowCount) return { entry: existing.rows[0], balance: Number(account.rows[0].balance), duplicate: true };
  }
  const balance = Number(account.rows[0].balance);
  let change = amount;
  if (balance + change < 0) {
    if (!clampToBalance) {
      throw new BillingError(402, 'INSUFFICIENT_CREDITS', `This needs ${-amount} credit${amount === -1 ? '' : 's'} and your balance is ${balance}. Buy a credit pack in Billing.`, { balance, required: -amount });
    }
    change = -balance;
    if (change === 0) return { entry: null, balance, duplicate: false };
  }
  const next = balance + change;
  await client.query('UPDATE billing_credit_accounts SET balance = $2, updated_at = NOW() WHERE organization_id = $1', [organizationId, next]);
  const entry = await client.query(
    `INSERT INTO billing_credit_ledger (id, organization_id, amount, balance_after, reason, reference_type, reference_id, payment_id, actor_user_id, note, idempotency_key)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`,
    [randomUUID(), organizationId, change, next, reason, referenceType, referenceId, paymentId, actorUserId, note, idempotencyKey],
  );
  return { entry: entry.rows[0], balance: next, duplicate: false };
}

export async function listCreditLedger(db, organizationId, limit = 100) {
  const result = await db.query(
    `SELECT id, amount, balance_after, reason, reference_type, reference_id, payment_id, note, created_at
     FROM billing_credit_ledger WHERE organization_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2`,
    [organizationId, limit],
  );
  return result.rows.map((row) => ({
    id: row.id, amount: Number(row.amount), balanceAfter: Number(row.balance_after), reason: row.reason,
    referenceType: row.reference_type, referenceId: row.reference_id, paymentId: row.payment_id, note: row.note, createdAt: row.created_at,
  }));
}
