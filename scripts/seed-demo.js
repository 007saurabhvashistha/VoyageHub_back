import 'dotenv/config';
import { createDatabase } from '../src/db/connect.js';
import { createApp } from '../src/app.js';
import { currentLegalDocuments } from '../src/services/legal.js';

/**
 * Creates ready-to-use demo accounts for local development and demos:
 * a verified travel agency, an approved DMC, an approved hotel and a platform admin.
 * Accounts are registered through the real registration API, then marked verified/approved
 * the way an operator would. Idempotent: existing demo accounts are left in place.
 *
 *   npm run db:seed-demo
 *
 * Refused when NODE_ENV=production.
 */
if (process.env.NODE_ENV === 'production') {
  console.error('Demo seeding is refused when NODE_ENV=production.');
  process.exit(1);
}

const PASSWORD = process.env.DEMO_PASSWORD || 'Demo@12345';
const ACCOUNTS = [
  { key: 'agency', email: 'agency@demo.voyagehub.test', fullName: 'Asha Mehta', organizationName: 'Demo Wanderlust Travels', businessType: 'agency' },
  { key: 'dmc', email: 'dmc@demo.voyagehub.test', fullName: 'Rahul Verma', organizationName: 'Demo Rajasthan Journeys DMC', businessType: 'dmc' },
  { key: 'hotel', email: 'hotel@demo.voyagehub.test', fullName: 'Neha Kapoor', organizationName: 'Demo Pink City Palace Hotel', businessType: 'hotelier' },
  { key: 'admin', email: 'admin@demo.voyagehub.test', fullName: 'Platform Operator', organizationName: 'Demo VoyageHub Operations', businessType: 'agency', admin: true },
];

const { pool, close, mode } = await createDatabase();
let server;
try {
  const ledger = await pool.query("SELECT to_regclass('public.schema_migrations') AS ledger");
  if (!ledger.rows[0].ledger) throw new Error('The database has no schema yet. Run `npm run db:migrate` first.');

  // Prefer Rajasthan (region) for the DMC and Jaipur (city) for the hotel; fall back to any active Indian destinations.
  const pick = async (kinds, preferredName) => {
    const result = await pool.query(
      `SELECT id, name, kind FROM destinations
       WHERE active AND country_code = 'IN' AND kind = ANY($1::text[])
       ORDER BY (lower(name) = lower($2)) DESC, population DESC NULLS LAST LIMIT 1`,
      [kinds, preferredName],
    );
    return result.rows[0] ?? null;
  };
  const dmcCoverage = await pick(['region', 'country'], 'Rajasthan');
  const hotelCity = await pick(['city'], 'Jaipur');
  if (!dmcCoverage || !hotelCity) {
    throw new Error('No Indian destinations found. Import them first: npm run destinations:import -- --country IN');
  }

  const legal = await currentLegalDocuments(pool);
  const app = createApp({ pool, emailVerificationRequired: false });
  server = await new Promise((resolve) => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)); });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  for (const account of ACCOUNTS) {
    const existing = await pool.query('SELECT id FROM users WHERE email = $1', [account.email]);
    if (!existing.rowCount) {
      const response = await fetch(`${baseUrl}/v1/auth/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          full_name: account.fullName,
          organization_name: account.organizationName,
          email: account.email,
          password: PASSWORD,
          country_code: 'IN',
          business_type: account.businessType,
          coverage_destination_ids: account.businessType === 'dmc' ? [dmcCoverage.id] : [],
          property_destination_id: account.businessType === 'hotelier' ? hotelCity.id : null,
          accepted_legal_document_ids: legal.map((document) => document.id),
        }),
      });
      if (response.status !== 201) {
        const body = await response.json().catch(() => ({}));
        throw new Error(`Registering ${account.email} failed: ${body?.error?.message ?? response.status}`);
      }
      console.log(`Registered ${account.email}`);
    } else {
      console.log(`Kept existing ${account.email}`);
    }

    const user = await pool.query(
      `UPDATE users SET email_verified_at = COALESCE(email_verified_at, NOW())${account.admin ? ', is_platform_admin = TRUE' : ''}
       WHERE email = $1 RETURNING id`,
      [account.email],
    );
    const membership = await pool.query(
      `SELECT m.organization_id FROM organization_memberships m WHERE m.user_id = $1 AND m.access_role = 'owner' ORDER BY m.created_at LIMIT 1`,
      [user.rows[0].id],
    );
    const organizationId = membership.rows[0].organization_id;

    if (account.businessType === 'agency') {
      await pool.query('UPDATE organizations SET verified_at = COALESCE(verified_at, NOW()) WHERE id = $1', [organizationId]);
      await pool.query(
        `INSERT INTO agency_verifications (organization_id, status, reason, submitted_at, decided_at, updated_at)
         VALUES ($1, 'approved', 'Demo account', NOW(), NOW(), NOW())
         ON CONFLICT (organization_id) DO UPDATE SET status = 'approved', decided_at = COALESCE(agency_verifications.decided_at, NOW()), updated_at = NOW()`,
        [organizationId],
      );
    } else {
      await pool.query(
        "UPDATE seller_profiles SET verification_status = 'approved', verification_reason = 'Demo account', updated_at = NOW() WHERE organization_id = $1",
        [organizationId],
      );
      await pool.query(
        "UPDATE hotel_properties SET verification_status = 'approved', ownership_check_status = 'verified' WHERE organization_id = $1",
        [organizationId],
      );
    }
  }

  console.log(`\nDemo data ready (${mode}). Sign in at the frontend with any of these (password: ${PASSWORD}):`);
  for (const account of ACCOUNTS) {
    const label = account.admin ? 'platform admin (business type: Travel agency; MFA setup is required on first sign-in)' : account.businessType;
    console.log(`  ${account.email.padEnd(30)} ${label}`);
  }
  console.log(`DMC covers ${dmcCoverage.name}; the hotel is in ${hotelCity.name}. Create an agency request for ${hotelCity.name} to see both sellers matched.`);
} catch (error) {
  console.error(`Demo seeding failed: ${error.message}`);
  process.exitCode = 1;
} finally {
  if (server) await new Promise((resolve) => server.close(resolve));
  await close();
}
