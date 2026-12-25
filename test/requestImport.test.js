import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { createApp } from '../src/app.js';
import { EmbeddedPostgresPool } from '../src/db/embeddedPool.js';
import { createDestination } from '../src/services/destinations.js';
import { parseImportCsv } from '../src/services/requestImport.js';

const migrationDirectory = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const migrations = await Promise.all((await readdir(migrationDirectory)).filter((name) => name.endsWith('.sql')).sort()
  .map((name) => readFile(`${migrationDirectory}${name}`, 'utf8')));
const tokenKey = randomBytes(32);
const mfaKey = randomBytes(32);
const testPassword = randomUUID();
const pools = new Map();
const day = (offset) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);

async function startApp(context) {
  const database = new PGlite();
  await database.waitReady;
  const pool = new EmbeddedPostgresPool(database);
  for (const migration of migrations) await pool.exec(migration);
  const country = await createDestination(pool, { kind: 'country', countryCode: 'AQ' });
  const first = await createDestination(pool, { kind: 'city', name: 'Import Harbour', countryCode: 'AQ', parentId: country.id, aliases: ['harbour town'] });
  const second = await createDestination(pool, { kind: 'city', name: 'Import Ridge', countryCode: 'AQ', parentId: country.id });
  const otherCountry = await createDestination(pool, { kind: 'country', countryCode: 'BV' });
  await createDestination(pool, { kind: 'city', name: 'Twin Town', countryCode: 'AQ', parentId: country.id });
  await createDestination(pool, { kind: 'city', name: 'Twin Town', countryCode: 'BV', parentId: otherCountry.id });
  const server = createApp({ pool, secureCookies: false, tokenEncryptionKey: tokenKey, mfaEncryptionKey: mfaKey, emailDelivery: async () => {} }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  pools.set(baseUrl, pool);
  context.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    pools.delete(baseUrl);
    await pool.end();
  });
  return { pool, baseUrl, first, second };
}

let accountCounter = 0;
async function register(baseUrl, { role, property = null }) {
  accountCounter += 1;
  const email = `import-${accountCounter}-${role}@example.test`;
  const response = await fetch(`${baseUrl}/v1/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      full_name: `Person ${accountCounter}`, organization_name: `Import Org ${accountCounter}`, email, country_code: 'AQ', business_type: role,
      property_destination_id: property, password: testPassword,
    }),
  });
  assert.equal(response.status, 201, await response.clone().text());
  const account = await response.json();
  await pools.get(baseUrl).query('UPDATE users SET email_verified_at = NOW() WHERE id = $1', [account.user.id]);
  const login = await fetch(`${baseUrl}/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password: testPassword, business_type: role }) });
  assert.equal(login.status, 200);
  return { session: await login.json(), cookie: login.headers.get('set-cookie').split(';')[0], organizationId: account.organization.id, userId: account.user.id };
}

async function upload(baseUrl, account, csv, mode = 'preview') {
  const form = new FormData();
  form.append('mode', mode);
  form.append('file', new Blob([csv], { type: 'text/csv' }), 'crm-export.csv');
  const response = await fetch(`${baseUrl}/v1/marketplace/requests/import`, {
    method: 'POST', headers: { cookie: account.cookie, 'x-csrf-token': account.session.csrfToken }, body: form,
  });
  return { response, body: await response.json() };
}

const header = 'Lead ID,Type,Destinations,Country,Start date,End date,Adults,Children,Child ages,Trip type,Services,Budget min,Budget max,Currency,Notes';

test('CSV parsing rejects empty and oversized files', () => {
  assert.match(parseImportCsv('a,b\n').error, /no lead rows/);
  assert.match(parseImportCsv(`a\n${'x\n'.repeat(101)}`).error, /at most 100/);
  assert.equal(parseImportCsv('a\n1\n').records.length, 1);
});

test('agencies preview and import CRM leads as drafts, skipping already-imported references', async (context) => {
  const { pool, baseUrl, first, second } = await startApp(context);
  const agency = await register(baseUrl, { role: 'agency' });
  const csv = [
    header,
    `CRM-1,Itinerary / package,Import Harbour:3; Import Ridge:2,AQ,${day(40)},${day(45)},2,1,7,Family,"hotel;transfers","1,50,000","2,00,000",INR,Sea view if possible`,
    `CRM-2,hotel_only,harbour town,,${day(50)},${day(52)},2,0,,honeymoon,,,,,`,
  ].join('\n');

  const preview = await upload(baseUrl, agency, csv);
  assert.equal(preview.response.status, 200, JSON.stringify(preview.body));
  assert.deepEqual(preview.body.totals, { rows: 2, ready: 2, duplicates: 0, invalid: 0 });
  assert.equal(preview.body.rows[0].route, 'Import Harbour 3N → Import Ridge 2N');
  assert.equal(preview.body.rows[0].nights, 5);
  assert.equal(preview.body.rows[1].requirementType, 'hotel_only');
  assert.equal(preview.body.rows[0].input, undefined);
  const before = await pool.query('SELECT COUNT(*)::int AS count FROM marketplace_requests');
  assert.equal(before.rows[0].count, 0, 'preview must not create requests');

  const imported = await upload(baseUrl, agency, csv, 'import');
  assert.equal(imported.response.status, 201, JSON.stringify(imported.body));
  assert.equal(imported.body.created.length, 2);
  const stored = await pool.query(
    `SELECT status, external_reference, destination_id, budget_min_minor::text, budget_currency, child_ages, special_requests, services, imported_at, seller_visible_snapshot
     FROM marketplace_requests WHERE agency_organization_id = $1 ORDER BY external_reference`,
    [agency.organizationId],
  );
  assert.deepEqual(stored.rows.map((row) => [row.status, row.external_reference]), [['draft', 'CRM-1'], ['draft', 'CRM-2']]);
  assert.equal(stored.rows[0].destination_id, first.id);
  assert.equal(stored.rows[0].budget_min_minor, '15000000');
  assert.deepEqual(stored.rows[0].child_ages, [7]);
  assert.deepEqual(stored.rows[0].services, ['hotel', 'transfers']);
  assert.deepEqual(stored.rows[1].services, ['hotel']);
  assert.ok(stored.rows[0].imported_at);
  assert.equal(stored.rows[0].seller_visible_snapshot, null, 'drafts have no seller snapshot until published');
  const stops = await pool.query(
    'SELECT destination_id, nights FROM request_destinations WHERE request_id = $1 ORDER BY sequence',
    [imported.body.created.find((row) => row.externalReference === 'CRM-1').id],
  );
  assert.deepEqual(stops.rows, [{ destination_id: first.id, nights: 3 }, { destination_id: second.id, nights: 2 }]);

  // The agency list shows the CRM reference; imported drafts publish through the normal flow.
  const list = await fetch(`${baseUrl}/v1/marketplace/requests`, { headers: { cookie: agency.cookie } }).then((response) => response.json());
  assert.deepEqual(list.requests.map((row) => row.externalReference).sort(), ['CRM-1', 'CRM-2']);
  const audit = await pool.query("SELECT details FROM organization_audit_events WHERE organization_id = $1 AND action = 'request.imported'", [agency.organizationId]);
  assert.equal(audit.rows[0].details.created, 2);

  // Re-importing a later CRM export adds only the new lead.
  const later = `${csv}\nCRM-3,itinerary,Import Ridge,AQ,${day(60)},${day(63)},4,0,,friends,sightseeing,,,,`;
  const laterPreview = await upload(baseUrl, agency, later);
  assert.deepEqual(laterPreview.body.totals, { rows: 3, ready: 1, duplicates: 2, invalid: 0 });
  assert.match(laterPreview.body.rows[0].message, /Already imported as LX-/);
  const laterImport = await upload(baseUrl, agency, later, 'import');
  assert.equal(laterImport.response.status, 201);
  assert.deepEqual(laterImport.body.created.map((row) => row.externalReference), ['CRM-3']);
  const again = await upload(baseUrl, agency, later, 'import');
  assert.equal(again.response.status, 409);
  assert.equal(again.body.error.code, 'IMPORT_NOTHING_NEW');
});

test('invalid rows are reported and block the import', async (context) => {
  const { pool, baseUrl } = await startApp(context);
  const agency = await register(baseUrl, { role: 'agency' });
  const csv = [
    header,
    `A-1,itinerary,Twin Town,,${day(40)},${day(42)},2,0,,family,hotel,,,,`,
    `A-2,itinerary,Nowhere Land,AQ,${day(40)},${day(42)},2,0,,family,hotel,,,,`,
    `A-3,itinerary,Import Ridge,AQ,${day(40)},${day(42)},2,1,,family,hotel,,,,`,
    `A-4,itinerary,Import Ridge,AQ,${day(40)},${day(42)},2,0,,family,hotel,,,,Mail me at lead@example.com`,
    `A-5,,Import Ridge,AQ,${day(40)},${day(42)},2,0,,family,hotel,,,,`,
    `A-6,itinerary,Twin Town,AQ,${day(40)},${day(42)},2,0,,family,hotel,,,,`,
    `A-6,itinerary,Import Ridge,AQ,${day(40)},${day(42)},2,0,,family,hotel,,,,`,
  ].join('\n');
  const preview = await upload(baseUrl, agency, csv);
  assert.equal(preview.response.status, 200);
  const byLine = Object.fromEntries(preview.body.rows.map((row) => [row.line, row]));
  assert.match(byLine[2].message, /more than one destination/);
  assert.match(byLine[3].message, /not in the destination list/);
  assert.match(byLine[4].message, /age for each child/);
  assert.match(byLine[5].message, /contact details/);
  assert.match(byLine[6].message, /requirement_type/);
  assert.equal(byLine[7].status, 'ready', 'a country code resolves a shared name');
  assert.equal(byLine[8].status, 'duplicate');
  assert.deepEqual(preview.body.totals, { rows: 7, ready: 1, duplicates: 1, invalid: 5 });

  const blocked = await upload(baseUrl, agency, csv, 'import');
  assert.equal(blocked.response.status, 422);
  assert.equal(blocked.body.error.code, 'IMPORT_HAS_INVALID_ROWS');
  const count = await pool.query('SELECT COUNT(*)::int AS count FROM marketplace_requests');
  assert.equal(count.rows[0].count, 0);

  const notCsv = await upload(baseUrl, agency, 'a,"b\n1,2');
  assert.equal(notCsv.response.status, 400);
  const badMode = await upload(baseUrl, agency, csv, 'publish');
  assert.equal(badMode.response.status, 400);
});

test('only agency members who can write requests may import', async (context) => {
  const { pool, baseUrl, first } = await startApp(context);
  const agency = await register(baseUrl, { role: 'agency' });
  const hotel = await register(baseUrl, { role: 'hotelier', property: first.id });
  const csv = `${header}\nR-1,itinerary,Import Ridge,AQ,${day(40)},${day(42)},2,0,,family,hotel,,,,`;

  const sellerAttempt = await upload(baseUrl, hotel, csv);
  assert.equal(sellerAttempt.response.status, 403);
  const template = await fetch(`${baseUrl}/v1/marketplace/requests/import/template`, { headers: { cookie: agency.cookie } }).then((response) => response.json());
  assert.ok(template.columns.includes('external_reference'));

  await pool.query("UPDATE organization_memberships SET access_role = 'viewer' WHERE user_id = $1", [agency.userId]);
  const viewerAttempt = await upload(baseUrl, agency, csv);
  assert.equal(viewerAttempt.response.status, 403);
  assert.equal(viewerAttempt.body.error.code, 'PERMISSION_DENIED');

  const noCsrf = await fetch(`${baseUrl}/v1/marketplace/requests/import`, { method: 'POST', headers: { cookie: agency.cookie }, body: new FormData() });
  assert.equal(noCsrf.status, 403);
});
