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
import { createTotpEnrollment } from '../src/services/totp.js';

const migrationDirectory = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const migrations = await Promise.all((await readdir(migrationDirectory)).filter((name) => name.endsWith('.sql')).sort()
  .map((name) => readFile(`${migrationDirectory}${name}`, 'utf8')));
const tokenKey = randomBytes(32);
const mfaKey = randomBytes(32);
const testPassword = randomUUID();

async function startApp(context) {
  const database = new PGlite();
  await database.waitReady;
  const pool = new EmbeddedPostgresPool(database);
  for (const migration of migrations) await pool.exec(migration);
  const country = await createDestination(pool, { kind: 'country', countryCode: 'AQ' });
  const city = await createDestination(pool, { kind: 'city', name: 'Review Place', countryCode: 'AQ', parentId: country.id });
  const server = createApp({ pool, secureCookies: false, tokenEncryptionKey: tokenKey, mfaEncryptionKey: mfaKey, emailDelivery: async () => {},
    comparisonRateFetch: async () => { throw new Error('rate provider offline in tests'); } }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  context.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await pool.end();
  });
  return { pool, baseUrl, city };
}

let accountCounter = 0;
async function registerUser(pool, baseUrl, role, cityId) {
  accountCounter += 1;
  const email = `${role}-written-review-${accountCounter}@example.test`;
  const response = await fetch(`${baseUrl}/v1/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      full_name: `${role} Reviewer ${accountCounter}`,
      organization_name: `${role} Review Org ${accountCounter}`,
      email,
      country_code: 'AQ',
      business_type: role,
      ...(role === 'dmc' ? { coverage_destination_ids: [cityId] } : {}),
      password: testPassword,
    }),
  });
  assert.equal(response.status, 201);
  const account = await response.json();
  await pool.query('UPDATE users SET email_verified_at = NOW() WHERE id = $1', [account.user.id]);
  if (role !== 'agency') await pool.query("UPDATE seller_profiles SET verification_status = 'approved' WHERE organization_id = $1", [account.organization.id]);
  const login = await fetch(`${baseUrl}/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: testPassword, business_type: role }),
  });
  assert.equal(login.status, 200);
  const session = await login.json();
  return { organizationId: account.organization.id, userId: account.user.id, email, cookie: login.headers.get('set-cookie').split(';')[0], csrfToken: session.csrfToken };
}

async function promoteAdmin(pool, account) {
  await pool.query('UPDATE users SET is_platform_admin = TRUE WHERE id = $1', [account.userId]);
  const enrollment = createTotpEnrollment(account.email, mfaKey);
  await pool.query('INSERT INTO user_mfa (user_id, secret_ciphertext, enabled) VALUES ($1, $2, TRUE)', [account.userId, enrollment.secretCiphertext]);
}

async function api(baseUrl, path, session, { method = 'GET', body } = {}) {
  const headers = { cookie: session.cookie };
  if (method !== 'GET') {
    headers['content-type'] = 'application/json';
    headers['x-csrf-token'] = session.csrfToken;
  }
  const response = await fetch(`${baseUrl}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) };
}

async function seedCompletedBooking(pool, agencyOrgId, sellerOrgId) {
  const requestId = randomUUID();
  const offerId = randomUUID();
  const awardId = randomUUID();
  await pool.query(
    `INSERT INTO marketplace_requests (id, request_code, agency_organization_id, destination, destination_country, requirement_type, travel_start_date, travel_end_date, nights, adults, group_type, services, response_deadline, status)
     VALUES ($1, $2, $3, 'Review Place', 'AQ', 'itinerary', '2025-01-01', '2025-01-04', 3, 2, 'honeymoon', ARRAY['guide']::text[], NOW() + INTERVAL '1 day', 'awarded')`,
    [requestId, `WR-${randomUUID().slice(0, 8)}`, agencyOrgId],
  );
  await pool.query(
    `INSERT INTO offers (id, request_id, seller_organization_id, offer_kind, total_minor, currency, validity_until, status)
     VALUES ($1, $2, $3, 'land_package', 10000, 'USD', NOW() + INTERVAL '1 day', 'accepted')`,
    [offerId, requestId, sellerOrgId],
  );
  await pool.query(
    `INSERT INTO awards (id, request_id, offer_id, agency_organization_id, seller_organization_id, status)
     VALUES ($1, $2, $3, $4, $5, 'booked')`,
    [awardId, requestId, offerId, agencyOrgId, sellerOrgId],
  );
  return awardId;
}

async function setEnabled(baseUrl, admin, value) {
  const result = await api(baseUrl, '/v1/admin/settings/written_reviews_enabled', admin, { method: 'PUT', body: { value } });
  assert.equal(result.status, 200);
}

const goodReview = 'Smooth transfers, friendly guides and every hotel matched the offer we accepted.';

test('written reviews: setting gate, permissions, moderation, reply, reports and audit', async (context) => {
  const { pool, baseUrl, city } = await startApp(context);
  const agency = await registerUser(pool, baseUrl, 'agency', city.id);
  const seller = await registerUser(pool, baseUrl, 'dmc', city.id);
  const otherSeller = await registerUser(pool, baseUrl, 'dmc', city.id);
  const admin = await registerUser(pool, baseUrl, 'agency', city.id);
  await promoteAdmin(pool, admin);
  const awardId = await seedCompletedBooking(pool, agency.organizationId, seller.organizationId);

  // Feature is off by default: nothing is shown and nothing can be written.
  const settings = await api(baseUrl, '/v1/admin/settings', admin);
  assert.equal(settings.body.settings.find((setting) => setting.key === 'written_reviews_enabled').value, false);
  assert.deepEqual((await api(baseUrl, `/v1/trust/bookings/${awardId}/written-review`, agency)).body, { enabled: false });
  const disabledWrite = await api(baseUrl, `/v1/trust/bookings/${awardId}/written-review`, agency, { method: 'PUT', body: { comment: goodReview } });
  assert.equal(disabledWrite.status, 404);
  assert.equal(disabledWrite.body.error.code, 'WRITTEN_REVIEWS_DISABLED');

  await setEnabled(baseUrl, admin, true);

  // A written review needs the star rating first.
  const beforeRating = await api(baseUrl, `/v1/trust/bookings/${awardId}/written-review`, agency, { method: 'PUT', body: { comment: goodReview } });
  assert.equal(beforeRating.status, 409);
  assert.equal(beforeRating.body.error.code, 'RATING_REQUIRED');
  assert.equal((await api(baseUrl, `/v1/trust/bookings/${awardId}/reviews`, agency, { method: 'POST', body: { rating: 5 } })).status, 201);

  // Length limits and contact-detail blocking.
  const tooShort = await api(baseUrl, `/v1/trust/bookings/${awardId}/written-review`, agency, { method: 'PUT', body: { comment: 'Great.' } });
  assert.equal(tooShort.status, 400);
  const withContact = await api(baseUrl, `/v1/trust/bookings/${awardId}/written-review`, agency, { method: 'PUT', body: { comment: `${goodReview} Email me at someone@example.com` } });
  assert.equal(withContact.status, 400);
  assert.equal(withContact.body.error.code, 'CONTACT_DETAILS_NOT_ALLOWED');

  // Organizations outside the booking cannot read or write its review.
  const outsider = await api(baseUrl, `/v1/trust/bookings/${awardId}/written-review`, otherSeller, { method: 'PUT', body: { comment: goodReview } });
  assert.equal(outsider.status, 404);
  assert.equal((await api(baseUrl, `/v1/trust/bookings/${awardId}/written-review`, otherSeller)).status, 404);

  const written = await api(baseUrl, `/v1/trust/bookings/${awardId}/written-review`, agency, { method: 'PUT', body: { comment: goodReview } });
  assert.equal(written.status, 200);
  assert.equal(written.body.review.status, 'pending');
  assert.equal(written.body.review.canEdit, true);

  // One review per side per booking: a second submission edits the same row.
  const edited = await api(baseUrl, `/v1/trust/bookings/${awardId}/written-review`, agency, { method: 'PUT', body: { comment: `${goodReview} Would book again.` } });
  assert.equal(edited.status, 200);
  assert.equal(edited.body.review.id, written.body.review.id);
  const rows = await pool.query('SELECT COUNT(*)::int AS count FROM organization_reviews WHERE award_id = $1 AND reviewer_organization_id = $2', [awardId, agency.organizationId]);
  assert.equal(rows.rows[0].count, 1);

  // Pending reviews are not visible to agencies or to the reviewed seller.
  const pendingPublic = await api(baseUrl, `/v1/trust/organizations/${seller.organizationId}/reviews`, admin);
  assert.equal(pendingPublic.status, 200);
  assert.deepEqual(pendingPublic.body.reviews, []);
  assert.equal((await api(baseUrl, `/v1/trust/bookings/${awardId}/written-review`, seller)).body.received, null);
  // Same-side organizations cannot browse each other's reviews.
  assert.equal((await api(baseUrl, `/v1/trust/organizations/${seller.organizationId}/reviews`, otherSeller)).status, 403);

  // The seller cannot reply before publication.
  const earlyReply = await api(baseUrl, `/v1/trust/bookings/${awardId}/written-review/reply`, seller, { method: 'PUT', body: { reply: 'Thank you for travelling with us.' } });
  assert.equal(earlyReply.status, 404);

  // Admin moderation: the queue lists it, a non-admin cannot decide, rejection needs a reason.
  const queue = await api(baseUrl, '/v1/admin/written-reviews?status=pending', admin);
  assert.equal(queue.status, 200);
  assert.equal(queue.body.reviews.length, 1);
  const reviewId = queue.body.reviews[0].id;
  assert.equal((await api(baseUrl, `/v1/admin/written-reviews/${reviewId}/decision`, agency, { method: 'POST', body: { target: 'comment', decision: 'published' } })).status, 403);
  assert.equal((await api(baseUrl, `/v1/admin/written-reviews/${reviewId}/decision`, admin, { method: 'POST', body: { target: 'comment', decision: 'rejected' } })).status, 400);
  const published = await api(baseUrl, `/v1/admin/written-reviews/${reviewId}/decision`, admin, { method: 'POST', body: { target: 'comment', decision: 'published' } });
  assert.equal(published.status, 200);
  assert.equal(published.body.review.commentStatus, 'published');
  const audit = await pool.query("SELECT action, actor_user_id, organization_id FROM organization_audit_events WHERE action LIKE 'written_review.%'");
  assert.deepEqual(audit.rows.map((row) => row.action), ['written_review.comment_published']);
  assert.equal(audit.rows[0].actor_user_id, admin.userId);
  assert.equal(audit.rows[0].organization_id, seller.organizationId);

  // Published reviews show anonymously to agencies.
  const publicReviews = await api(baseUrl, `/v1/trust/organizations/${seller.organizationId}/reviews`, admin);
  assert.equal(publicReviews.body.reviews.length, 1);
  assert.equal(publicReviews.body.reviews[0].reviewerLabel, 'Verified travel agency');
  assert.equal(publicReviews.body.reviews[0].rating, 5);
  assert.ok(!JSON.stringify(publicReviews.body).includes(agency.organizationId));

  // Only the reviewer can edit; the reviewed seller has no review of its own to edit and cannot touch the agency's.
  const sellerEdit = await api(baseUrl, `/v1/trust/bookings/${awardId}/written-review`, seller, { method: 'PUT', body: { comment: goodReview } });
  assert.equal(sellerEdit.status, 409);
  assert.equal(sellerEdit.body.error.code, 'RATING_REQUIRED');
  const stillAgencyText = await pool.query('SELECT comment FROM organization_reviews WHERE id = $1', [reviewId]);
  assert.match(stillAgencyText.rows[0].comment, /Would book again/);

  // Reply once, moderated and contact-blocked.
  const contactReply = await api(baseUrl, `/v1/trust/bookings/${awardId}/written-review/reply`, seller, { method: 'PUT', body: { reply: 'Call us on +44 20 7946 0958 next time.' } });
  assert.equal(contactReply.status, 400);
  const reply = await api(baseUrl, `/v1/trust/bookings/${awardId}/written-review/reply`, seller, { method: 'PUT', body: { reply: 'Thank you for travelling with us.' } });
  assert.equal(reply.status, 200);
  assert.equal(reply.body.review.reply.status, 'pending');
  const secondReply = await api(baseUrl, `/v1/trust/bookings/${awardId}/written-review/reply`, seller, { method: 'PUT', body: { reply: 'Another reply to the same review.' } });
  assert.equal(secondReply.status, 409);
  assert.equal(secondReply.body.error.code, 'REPLY_ALREADY_SUBMITTED');
  assert.equal((await api(baseUrl, `/v1/trust/organizations/${seller.organizationId}/reviews`, admin)).body.reviews[0].reply, null);
  assert.equal((await api(baseUrl, `/v1/admin/written-reviews/${reviewId}/decision`, admin, { method: 'POST', body: { target: 'reply', decision: 'published' } })).status, 200);
  assert.equal((await api(baseUrl, `/v1/trust/organizations/${seller.organizationId}/reviews`, admin)).body.reviews[0].reply.text, 'Thank you for travelling with us.');

  // The reviewed party can report the published review through the existing report flow; others cannot.
  const report = await api(baseUrl, '/v1/marketplace/reports', seller, { method: 'POST', body: { target_type: 'review', target_id: reviewId, category: 'abusive', details: 'This review misdescribes the trip.' } });
  assert.equal(report.status, 201);
  const otherReport = await api(baseUrl, '/v1/marketplace/reports', otherSeller, { method: 'POST', body: { target_type: 'review', target_id: reviewId, category: 'abusive', details: 'This review misdescribes the trip.' } });
  assert.equal(otherReport.status, 404);

  // Turning the setting off hides published reviews everywhere.
  await setEnabled(baseUrl, admin, false);
  assert.deepEqual((await api(baseUrl, `/v1/trust/organizations/${seller.organizationId}/reviews`, admin)).body, { enabled: false, reviews: [] });
  assert.deepEqual((await api(baseUrl, `/v1/trust/bookings/${awardId}/written-review`, seller)).body, { enabled: false });
  await setEnabled(baseUrl, admin, true);

  // Admin can take a published review down after a report; it disappears and the decision is audited.
  const takeDown = await api(baseUrl, `/v1/admin/written-reviews/${reviewId}/decision`, admin, { method: 'POST', body: { target: 'comment', decision: 'rejected', note: 'Upheld report: unverifiable claims.' } });
  assert.equal(takeDown.status, 200);
  assert.deepEqual((await api(baseUrl, `/v1/trust/organizations/${seller.organizationId}/reviews`, admin)).body.reviews, []);
  const own = await api(baseUrl, `/v1/trust/bookings/${awardId}/written-review`, agency);
  assert.equal(own.body.own.status, 'rejected');
  assert.equal(own.body.own.moderationNote, 'Upheld report: unverifiable claims.');
  const actions = await pool.query("SELECT action FROM organization_audit_events WHERE action LIKE 'written_review.%' ORDER BY created_at, action");
  assert.deepEqual(actions.rows.map((row) => row.action).sort(), ['written_review.comment_published', 'written_review.comment_rejected', 'written_review.reply_published'].sort());

  // Edit window: once it has passed the author cannot edit any more.
  await pool.query("UPDATE organization_reviews SET comment_submitted_at = NOW() - INTERVAL '15 days' WHERE id = $1", [reviewId]);
  const late = await api(baseUrl, `/v1/trust/bookings/${awardId}/written-review`, agency, { method: 'PUT', body: { comment: goodReview } });
  assert.equal(late.status, 409);
  assert.equal(late.body.error.code, 'REVIEW_EDIT_WINDOW_CLOSED');
  assert.equal((await api(baseUrl, `/v1/trust/bookings/${awardId}/written-review`, agency)).body.canWrite, false);
});

test('written reviews: view-only members cannot write and incomplete trips are refused', async (context) => {
  const { pool, baseUrl, city } = await startApp(context);
  const agency = await registerUser(pool, baseUrl, 'agency', city.id);
  const seller = await registerUser(pool, baseUrl, 'dmc', city.id);
  await pool.query("INSERT INTO platform_settings (setting_key, setting_value) VALUES ('written_reviews_enabled', 'true'::jsonb)");
  const awardId = await seedCompletedBooking(pool, agency.organizationId, seller.organizationId);
  assert.equal((await api(baseUrl, `/v1/trust/bookings/${awardId}/reviews`, seller, { method: 'POST', body: { rating: 4 } })).status, 201);

  await pool.query("UPDATE organization_memberships SET access_role = 'viewer' WHERE organization_id = $1", [seller.organizationId]);
  const viewer = await api(baseUrl, `/v1/trust/bookings/${awardId}/written-review`, seller, { method: 'PUT', body: { comment: goodReview } });
  assert.equal(viewer.status, 403);
  await pool.query("UPDATE organization_memberships SET access_role = 'owner' WHERE organization_id = $1", [seller.organizationId]);

  await pool.query("UPDATE awards SET status = 'awarded' WHERE id = $1", [awardId]);
  const notBooked = await api(baseUrl, `/v1/trust/bookings/${awardId}/written-review`, seller, { method: 'PUT', body: { comment: goodReview } });
  assert.equal(notBooked.status, 409);
  assert.equal(notBooked.body.error.code, 'RATING_NOT_YET_AVAILABLE');
  await pool.query("UPDATE awards SET status = 'booked' WHERE id = $1", [awardId]);

  // Seller-written reviews of agencies follow the same audience rule: sellers see them, agencies do not.
  const written = await api(baseUrl, `/v1/trust/bookings/${awardId}/written-review`, seller, { method: 'PUT', body: { comment: 'Clear rooming list and quick payment, a pleasure to work with.' } });
  assert.equal(written.status, 200);
  await pool.query("UPDATE organization_reviews SET comment_status = 'published', comment_moderated_at = NOW() WHERE id = $1", [written.body.review.id]);
  const sellerView = await api(baseUrl, `/v1/trust/organizations/${agency.organizationId}/reviews`, seller);
  assert.equal(sellerView.body.reviews[0].reviewerLabel, 'Verified DMC');
  assert.equal((await api(baseUrl, `/v1/trust/organizations/${agency.organizationId}/reviews`, agency)).status, 403);

  // Sellers read agency reviews through a request they were matched to, without learning the agency id.
  const { request_id: requestId } = (await pool.query('SELECT request_id FROM awards WHERE id = $1', [awardId])).rows[0];
  const otherSeller = await registerUser(pool, baseUrl, 'dmc', city.id);
  assert.equal((await api(baseUrl, `/v1/trust/requests/${requestId}/agency-reviews`, otherSeller)).status, 404);
  await pool.query('INSERT INTO request_targets (request_id, seller_organization_id) VALUES ($1, $2)', [requestId, otherSeller.organizationId]);
  const viaRequest = await api(baseUrl, `/v1/trust/requests/${requestId}/agency-reviews`, otherSeller);
  assert.equal(viaRequest.status, 200);
  assert.deepEqual(viaRequest.body.reviews.map((review) => review.reviewerLabel), ['Verified DMC']);
  assert.ok(!JSON.stringify(viaRequest.body).includes(agency.organizationId));
  assert.equal((await api(baseUrl, `/v1/trust/requests/${requestId}/agency-reviews`, agency)).status, 403);
});

test('written reviews: data export includes authored text and organization closure removes it', async (context) => {
  const { closeOrganization } = await import('../src/services/accountLifecycle.js');
  const { pool, baseUrl, city } = await startApp(context);
  const agency = await registerUser(pool, baseUrl, 'agency', city.id);
  const seller = await registerUser(pool, baseUrl, 'dmc', city.id);
  await pool.query("INSERT INTO platform_settings (setting_key, setting_value) VALUES ('written_reviews_enabled', 'true'::jsonb)");
  const awardId = await seedCompletedBooking(pool, agency.organizationId, seller.organizationId);
  assert.equal((await api(baseUrl, `/v1/trust/bookings/${awardId}/reviews`, agency, { method: 'POST', body: { rating: 4 } })).status, 201);
  const written = await api(baseUrl, `/v1/trust/bookings/${awardId}/written-review`, agency, { method: 'PUT', body: { comment: goodReview } });
  assert.equal(written.status, 200);
  await pool.query("UPDATE organization_reviews SET comment_status = 'published', comment_moderated_at = NOW() WHERE id = $1", [written.body.review.id]);
  assert.equal((await api(baseUrl, `/v1/trust/bookings/${awardId}/written-review/reply`, seller, { method: 'PUT', body: { reply: 'Thank you for travelling with us.' } })).status, 200);

  const agencyExport = await api(baseUrl, '/v1/account/export', agency);
  assert.equal(agencyExport.status, 200);
  assert.deepEqual(agencyExport.body.organization.writtenReviews.map((row) => [row.comment, row.status, row.rating]), [[goodReview, 'published', 4]]);
  assert.deepEqual(agencyExport.body.organization.writtenReviewReplies, []);
  const sellerExport = await api(baseUrl, '/v1/account/export', seller);
  assert.deepEqual(sellerExport.body.organization.writtenReviewReplies.map((row) => [row.reply, row.status]), [['Thank you for travelling with us.', 'pending']]);
  assert.deepEqual(sellerExport.body.organization.writtenReviews, []);

  // Closing the agency removes the review text it wrote but keeps the star rating.
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    assert.equal(await closeOrganization(client, agency.organizationId), true);
    await client.query('COMMIT');
  } finally {
    client.release();
  }
  let row = (await pool.query('SELECT rating, comment, comment_status, reply, reply_status FROM organization_reviews WHERE id = $1', [written.body.review.id])).rows[0];
  assert.deepEqual([row.rating, row.comment, row.comment_status, row.reply, row.reply_status], [4, null, null, 'Thank you for travelling with us.', 'pending']);

  // Closing the seller removes the reply it wrote.
  const sellerClient = await pool.connect();
  try {
    await sellerClient.query('BEGIN');
    await closeOrganization(sellerClient, seller.organizationId);
    await sellerClient.query('COMMIT');
  } finally {
    sellerClient.release();
  }
  row = (await pool.query('SELECT rating, reply, reply_status FROM organization_reviews WHERE id = $1', [written.body.review.id])).rows[0];
  assert.deepEqual([row.rating, row.reply, row.reply_status], [4, null, null]);
});
