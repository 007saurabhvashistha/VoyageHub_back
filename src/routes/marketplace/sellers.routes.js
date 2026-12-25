import { randomUUID } from 'node:crypto';
import { requireCapability } from '../../services/permissions.js';
import { config, isCurrencyCode } from '../../config/index.js';
import { capabilities, requirementTypes } from '../../config/referenceData.js';
import { parseWith } from '../../utils/validation.js';
import { z } from 'zod';
import { sellerProfileResponse } from '../../services/destinations.js';
import { rerouteRequest } from '../../services/routing.js';
import { organizationIsActive } from '../../services/organizationLifecycle.js';
import { fail } from './shared.js';
import { sellerSettingsSchema } from './schemas.js';
import { uuidPattern, validDate } from '../../services/marketplaceRequests.js';
import { applyBlocksToInventory, listBlockedDates } from '../../services/hotelBlockedDates.js';
import { featuredListingsActive } from '../../services/billing/service.js';

// Seller profile/settings, supplier directory and favourites, hotel inventory.
export function registerSellerRoutes(router, { pool, storage }) {
  router.get('/seller-profile', async (request, response, next) => {
    if (!['dmc', 'hotelier'].includes(request.auth.business_type)) return fail(response, 403, 'ROLE_FORBIDDEN', 'Seller profile is only available to DMCs and hoteliers.');
    try {
      const profile = await sellerProfileResponse(pool, request.auth.organization_id);
      if (!profile) return fail(response, 404, 'PROFILE_NOT_FOUND', 'Seller profile was not found.');
      return response.json(profile);
    } catch (error) {
      return next(error);
    }
  });

  router.put('/seller-settings', requireCapability(capabilities.profileManage), async (request, response, next) => {
    if (!['dmc', 'hotelier'].includes(request.auth.business_type)) return fail(response, 403, 'ROLE_FORBIDDEN', 'Seller settings are only available to DMCs and hoteliers.');
    const input = parseWith(sellerSettingsSchema, request.body);
    if (input.error) return fail(response, 400, 'VALIDATION_ERROR', input.error);
    if (request.auth.business_type !== 'dmc' && (
      input.data.handled_group_types.length || input.data.minimum_group_size != null
      || input.data.budget_min_minor != null || input.data.budget_max_minor != null || input.data.languages.length
    )) return fail(response, 400, 'VALIDATION_ERROR', 'Only DMCs can set trip, group, budget and language preferences.');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const current = await client.query(
        `SELECT handled_group_types, minimum_group_size, budget_min_minor, budget_max_minor, budget_currency, languages, accepting_requests
         FROM seller_profiles WHERE organization_id = $1 FOR UPDATE`,
        [request.auth.organization_id],
      );
      if (!current.rowCount) {
        await client.query('ROLLBACK');
        return fail(response, 404, 'PROFILE_NOT_FOUND', 'Seller profile was not found.');
      }
      const old = current.rows[0];
      const settings = input.data;
      const changed = JSON.stringify({ groups: old.handled_group_types, minimum: old.minimum_group_size, min: old.budget_min_minor == null ? null : Number(old.budget_min_minor), max: old.budget_max_minor == null ? null : Number(old.budget_max_minor), currency: old.budget_currency, languages: old.languages, accepting: old.accepting_requests })
        !== JSON.stringify({ groups: settings.handled_group_types, minimum: settings.minimum_group_size, min: settings.budget_min_minor, max: settings.budget_max_minor, currency: settings.budget_currency, languages: settings.languages, accepting: settings.accepting_requests });
      const matchingChanged = JSON.stringify({ groups: old.handled_group_types, minimum: old.minimum_group_size, min: old.budget_min_minor == null ? null : Number(old.budget_min_minor), max: old.budget_max_minor == null ? null : Number(old.budget_max_minor), currency: old.budget_currency })
        !== JSON.stringify({ groups: settings.handled_group_types, minimum: settings.minimum_group_size, min: settings.budget_min_minor, max: settings.budget_max_minor, currency: settings.budget_currency });
      const resumed = old.accepting_requests === false && settings.accepting_requests;
      if (changed) {
        await client.query(
          `INSERT INTO seller_profile_changes (id, seller_organization_id, changed_by_user_id, previous_profile, updated_profile)
           VALUES ($1, $2, $3, $4, $5)`,
          [randomUUID(), request.auth.organization_id, request.auth.user_id,
            JSON.stringify({ ...old, budget_min_minor: old.budget_min_minor == null ? null : Number(old.budget_min_minor), budget_max_minor: old.budget_max_minor == null ? null : Number(old.budget_max_minor) }),
            JSON.stringify(settings)],
        );
        await client.query(
          `UPDATE seller_profiles SET handled_group_types = $2, minimum_group_size = $3,
             budget_min_minor = $4, budget_max_minor = $5, budget_currency = $6,
             languages = $7, accepting_requests = $8, updated_at = NOW()
           WHERE organization_id = $1`,
          [request.auth.organization_id, settings.handled_group_types, settings.minimum_group_size,
            settings.budget_min_minor, settings.budget_max_minor, settings.budget_currency, settings.languages, settings.accepting_requests],
        );
      }
      let reroutedRequests = 0;
      if (matchingChanged || resumed) {
        const requirementTypesForRole = requirementTypes.filter((type) => type.audience === request.auth.business_type).map((type) => type.value);
        const openRequests = await client.query("SELECT id FROM marketplace_requests WHERE status = 'open' AND requirement_type = ANY($1::text[]) ORDER BY created_at, id", [requirementTypesForRole]);
        for (const row of openRequests.rows) {
          await rerouteRequest(client, row.id, { alertNew: true });
          reroutedRequests += 1;
        }
      }
      await client.query('COMMIT');
      return response.json({ ...(await sellerProfileResponse(client, request.auth.organization_id)), changed, reroutedRequests });
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      return next(error);
    } finally {
      client.release();
    }
  });

  router.get('/suppliers', async (request, response, next) => {
    if (request.auth.business_type !== 'agency') return fail(response, 403, 'ROLE_FORBIDDEN', 'The supplier directory is only available to travel agencies.');
    const search = typeof request.query.search === 'string' ? request.query.search.trim() : '';
    const country = typeof request.query.country === 'string' ? request.query.country.toUpperCase() : '';
    const favoritesOnly = request.query.favorites_only === 'true';
    if (request.query.favorites_only != null && !['true', 'false'].includes(request.query.favorites_only)) return fail(response, 400, 'VALIDATION_ERROR', 'Choose whether to show only preferred suppliers.');
    const limit = Number(request.query.limit ?? 25);
    const offset = Number(request.query.offset ?? 0);
    if (search.length > 120 || (country && !/^[A-Z]{2}$/.test(country)) || !Number.isInteger(limit) || limit < 1 || limit > 50 || !Number.isInteger(offset) || offset < 0 || offset > 100000) {
      return fail(response, 400, 'VALIDATION_ERROR', 'Use a search up to 120 characters, an ISO country code, and valid pagination values.');
    }
    try {
      const searchPattern = search ? `%${search}%` : null;
      // Paid featured listings rank first only while the featured-listings switch is on.
      const featuredOn = await featuredListingsActive(pool);
      const values = [searchPattern, country || null, request.auth.organization_id, favoritesOnly];
      const where = `p.verification_status = 'approved' AND p.accepting_requests AND ${organizationIsActive('o')} AND o.business_type IN ('dmc', 'hotelier')
        AND ($1::text IS NULL OR o.name ILIKE $1 OR p.property_city ILIKE $1
          OR EXISTS (SELECT 1 FROM unnest(p.coverage_destinations) AS destination WHERE destination ILIKE $1))
        AND ($2::text IS NULL OR o.country_code = $2)
        AND (NOT $4::boolean OR EXISTS (SELECT 1 FROM agency_preferred_sellers preferred
          WHERE preferred.agency_organization_id = $3 AND preferred.seller_organization_id = o.id))`;
      const count = await pool.query(
        `SELECT COUNT(*) AS total FROM seller_profiles p JOIN organizations o ON o.id = p.organization_id WHERE ${where}`,
        values,
      );
      const result = await pool.query(
        `SELECT o.id AS organization_id, o.name AS organization_name, o.business_type, o.country_code,
          p.coverage_destinations, p.property_city,
          EXISTS (SELECT 1 FROM agency_preferred_sellers preferred
            WHERE preferred.agency_organization_id = $3 AND preferred.seller_organization_id = o.id) AS is_favorite,
          ($7::boolean AND EXISTS (SELECT 1 FROM billing_featured_listings featured WHERE featured.organization_id = o.id
            AND featured.canceled_at IS NULL AND featured.starts_at <= NOW() AND featured.ends_at > NOW())) AS is_featured
         FROM seller_profiles p JOIN organizations o ON o.id = p.organization_id
         WHERE ${where}
         ORDER BY is_favorite DESC, is_featured DESC, o.name ASC, o.id ASC LIMIT $5 OFFSET $6`,
        [...values, limit, offset, featuredOn],
      );
      return response.json({
        suppliers: result.rows.map((row) => ({
          organizationId: row.organization_id,
          name: row.organization_name,
          type: row.business_type,
          countryCode: row.country_code,
          coverageDestinations: row.coverage_destinations,
          propertyCity: row.property_city,
          isFavorite: row.is_favorite,
          featured: row.is_featured,
          verified: true,
        })),
        pagination: { limit, offset, total: Number(count.rows[0].total) },
      });
    } catch (error) {
      return next(error);
    }
  });

  router.get('/suppliers/favorites', async (request, response, next) => {
    if (request.auth.business_type !== 'agency') return fail(response, 403, 'ROLE_FORBIDDEN', 'Preferred suppliers are only available to travel agencies.');
    try {
      const result = await pool.query(
        `SELECT organization.id AS organization_id, organization.name AS organization_name,
                organization.business_type, organization.country_code, organization.suspended_at,
                profile.accepting_requests, profile.verification_status, profile.coverage_destinations,
                profile.property_city, preferred.created_at
         FROM agency_preferred_sellers preferred
         JOIN organizations organization ON organization.id = preferred.seller_organization_id
         LEFT JOIN seller_profiles profile ON profile.organization_id = organization.id
         WHERE preferred.agency_organization_id = $1
         ORDER BY organization.name, organization.id`,
        [request.auth.organization_id],
      );
      return response.json({ suppliers: result.rows.map((row) => ({
        organizationId: row.organization_id,
        name: row.organization_name,
        type: row.business_type,
        countryCode: row.country_code,
        coverageDestinations: row.coverage_destinations ?? [],
        propertyCity: row.property_city ?? null,
        isEligible: row.suspended_at == null && row.verification_status === 'approved' && row.accepting_requests === true,
        addedAt: row.created_at,
      })) });
    } catch (error) {
      return next(error);
    }
  });

  router.post('/suppliers/:sellerOrganizationId/favorite', requireCapability(capabilities.requestWrite), async (request, response, next) => {
    if (request.auth.business_type !== 'agency') return fail(response, 403, 'ROLE_FORBIDDEN', 'Only travel agencies can save preferred suppliers.');
    if (!z.uuid().safeParse(request.params.sellerOrganizationId).success) return fail(response, 400, 'VALIDATION_ERROR', 'Choose a valid supplier.');
    try {
      const seller = await pool.query(
        `SELECT organization.id FROM organizations organization
         JOIN seller_profiles profile ON profile.organization_id = organization.id
         WHERE organization.id = $1 AND organization.business_type IN ('dmc', 'hotelier')
           AND profile.verification_status = 'approved' AND profile.accepting_requests
           AND ${organizationIsActive('organization')}`,
        [request.params.sellerOrganizationId],
      );
      if (!seller.rowCount) return fail(response, 404, 'SUPPLIER_NOT_AVAILABLE', 'Only active, verified suppliers can be saved.');
      await pool.query(
        `INSERT INTO agency_preferred_sellers (agency_organization_id, seller_organization_id)
         VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [request.auth.organization_id, request.params.sellerOrganizationId],
      );
      return response.status(204).end();
    } catch (error) {
      return next(error);
    }
  });

  router.delete('/suppliers/:sellerOrganizationId/favorite', requireCapability(capabilities.requestWrite), async (request, response, next) => {
    if (request.auth.business_type !== 'agency') return fail(response, 403, 'ROLE_FORBIDDEN', 'Only travel agencies can manage preferred suppliers.');
    if (!z.uuid().safeParse(request.params.sellerOrganizationId).success) return fail(response, 400, 'VALIDATION_ERROR', 'Choose a valid supplier.');
    try {
      await pool.query(
        'DELETE FROM agency_preferred_sellers WHERE agency_organization_id = $1 AND seller_organization_id = $2',
        [request.auth.organization_id, request.params.sellerOrganizationId],
      );
      return response.status(204).end();
    } catch (error) {
      return next(error);
    }
  });

  router.get('/hotel/inventory', async (request, response, next) => {
    if (request.auth.business_type !== 'hotelier') return fail(response, 403, 'ROLE_FORBIDDEN', 'Only hotelier accounts can view room inventory.');
    const from = request.query.from;
    const to = request.query.to;
    if (!validDate(from) || !validDate(to) || to < from || (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000 > 90) {
      return fail(response, 400, 'VALIDATION_ERROR', 'Choose an inventory date range of up to 90 days.');
    }
    try {
      const result = await pool.query(
        `SELECT id, inventory_date, room_type, available_rooms, nightly_rate_minor, currency, updated_at
         FROM hotel_room_inventory WHERE organization_id = $1 AND inventory_date BETWEEN $2 AND $3
         ORDER BY inventory_date, room_type`,
        [request.auth.organization_id, from, to],
      );
      const inventory = result.rows.map((row) => ({ id: row.id, date: row.inventory_date instanceof Date ? row.inventory_date.toISOString().slice(0, 10) : row.inventory_date, roomType: row.room_type, availableRooms: row.available_rooms, nightlyRateMinor: row.nightly_rate_minor, currency: row.currency, updatedAt: row.updated_at }));
      // Blocked (stop-sell) days read as 0 available; configuredRooms keeps the stored count so saving does not overwrite it.
      const blocks = await listBlockedDates(pool, request.auth.organization_id, from, to);
      return response.json({ inventory: applyBlocksToInventory(inventory, blocks), blocks });
    } catch (error) {
      return next(error);
    }
  });

  router.get('/hotel-properties/:propertyId/photos', async (request, response, next) => {
    if (request.auth.business_type !== 'agency') return fail(response, 403, 'ROLE_FORBIDDEN', 'Only requesting agencies can view hotel offer photos.');
    if (!uuidPattern.test(request.params.propertyId)) return fail(response, 404, 'HOTEL_NOT_FOUND', 'Hotel was not found.');
    if (!storage) return fail(response, 503, 'STORAGE_NOT_CONFIGURED', 'Hotel photos need private file storage.');
    try {
      const eligible = await pool.query(
        `SELECT 1 FROM hotel_properties property
         WHERE property.id = $1 AND property.active AND property.verification_status = 'approved'
           AND EXISTS (SELECT 1 FROM offers offer JOIN marketplace_requests request ON request.id = offer.request_id
             WHERE offer.hotel_property_id = property.id AND request.agency_organization_id = $2
               AND offer.status IN ('submitted', 'shortlisted', 'accepted'))`,
        [request.params.propertyId, request.auth.organization_id],
      );
      if (!eligible.rowCount) return fail(response, 404, 'HOTEL_NOT_FOUND', 'Hotel was not found on one of your requests.');
      const photos = await pool.query(
        `SELECT id, original_filename, content_type, size_bytes, storage_key, storage_provider, created_at
         FROM hotel_property_photos WHERE property_id = $1 AND scan_status = 'clean' AND deleted_at IS NULL ORDER BY created_at, id`,
        [request.params.propertyId],
      );
      const entries = [];
      for (const photo of photos.rows) {
        if (photo.storage_provider !== storage.provider) continue;
        const expiresInSeconds = config.documents.downloadUrlTtlSeconds;
        const url = await storage.createDownloadUrl(photo.storage_key, { expiresInSeconds, contentType: photo.content_type });
        entries.push({ id: photo.id, filename: photo.original_filename, contentType: photo.content_type, sizeBytes: photo.size_bytes, url, expiresAt: new Date(Date.now() + expiresInSeconds * 1000).toISOString() });
      }
      return response.json({ photos: entries });
    } catch (error) {
      return next(error);
    }
  });

  router.put('/hotel/inventory', requireCapability(capabilities.profileManage), async (request, response, next) => {
    if (request.auth.business_type !== 'hotelier') return fail(response, 403, 'ROLE_FORBIDDEN', 'Only hotelier accounts can update room inventory.');
    if (!Array.isArray(request.body?.inventory) || request.body.inventory.length < 1 || request.body.inventory.length > 300) return fail(response, 400, 'VALIDATION_ERROR', 'Submit between 1 and 300 room inventory rows.');
    const inventory = [];
    const uniqueKeys = new Set();
    for (const item of request.body.inventory) {
      const date = item?.date;
      const roomType = typeof item?.room_type === 'string' ? item.room_type.trim() : '';
      const availableRooms = Number(item?.available_rooms);
      const nightlyRateMinor = item?.nightly_rate_minor == null || item.nightly_rate_minor === '' ? null : Number(item.nightly_rate_minor);
      const currency = typeof item?.currency === 'string' ? item.currency.toUpperCase() : config.defaultCurrency;
      if (!validDate(date) || roomType.length < 2 || roomType.length > 120 || !Number.isInteger(availableRooms) || availableRooms < 0 || availableRooms > 100) return fail(response, 400, 'VALIDATION_ERROR', 'Each row needs a valid date, room type and availability from 0 to 100.');
      if (nightlyRateMinor != null && (!Number.isSafeInteger(nightlyRateMinor) || nightlyRateMinor < 0)) return fail(response, 400, 'VALIDATION_ERROR', 'Nightly rate must be non-negative integer minor units.');
      if (!isCurrencyCode(currency)) return fail(response, 400, 'VALIDATION_ERROR', 'Use an ISO 4217 currency code.');
      const uniqueKey = `${date}|${roomType.toLowerCase()}`;
      if (uniqueKeys.has(uniqueKey)) return fail(response, 400, 'VALIDATION_ERROR', 'Room type and date rows must be unique.');
      uniqueKeys.add(uniqueKey);
      inventory.push({ date, roomType, availableRooms, nightlyRateMinor, currency });
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (const item of inventory) {
        await client.query(
          `INSERT INTO hotel_room_inventory (id, organization_id, inventory_date, room_type, available_rooms, nightly_rate_minor, currency)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (organization_id, inventory_date, room_type) DO UPDATE SET
             available_rooms = EXCLUDED.available_rooms, nightly_rate_minor = EXCLUDED.nightly_rate_minor,
             currency = EXCLUDED.currency, updated_at = NOW()`,
          [randomUUID(), request.auth.organization_id, item.date, item.roomType, item.availableRooms, item.nightlyRateMinor, item.currency],
        );
      }
      await client.query('COMMIT');
      return response.status(200).json({ savedCount: inventory.length });
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      return next(error);
    } finally {
      client.release();
    }
  });
}
