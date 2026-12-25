import { randomBytes, randomUUID } from 'node:crypto';
import { parse } from 'csv-parse/sync';
import { z } from 'zod';
import { config, isCountryCode } from '../config/index.js';
import { groupTypes, hotelCategories, mealPlans, requirementTypes, serviceTypes } from '../config/referenceData.js';
import { normalizeSearchText } from './destinations.js';
import { hourMs, replaceStops, resolveStops, travellersText, uuidPattern, validDate, validRequest } from './marketplaceRequests.js';
import { routeLabel } from './routing.js';

// CRM import: an agency uploads a CSV exported from its CRM; every valid row becomes a draft request.
// Drafts still go through the normal seller-visible preview before publishing, so nothing reaches sellers here.
export const MAX_IMPORT_ROWS = 100;
export const MAX_IMPORT_FILE_BYTES = 1024 * 1024;

export const importModeSchema = z.enum(['preview', 'import'], { error: 'Choose preview or import.' });

// Raw cell values after header normalization; semantic checks are left to validRequest so imports and the form agree.
const cell = (max) => z.string().trim().max(max, `Keep this value under ${max} characters.`).optional().transform((value) => value || null);
const rowSchema = z.object({
  external_reference: cell(80),
  requirement_type: cell(40),
  destinations: cell(1000),
  country: cell(60),
  travel_start_date: cell(20),
  travel_end_date: cell(20),
  travel_month: cell(20),
  nights: cell(10),
  adults: cell(10),
  children: cell(10),
  infants: cell(10),
  child_ages: cell(200),
  group_type: cell(40),
  hotel_category: cell(20),
  room_count: cell(10),
  meal_plan: cell(40),
  services: cell(200),
  budget_min: cell(30),
  budget_max: cell(30),
  budget_currency: cell(10),
  response_deadline: cell(40),
  special_requests: cell(2000),
});

// Header spellings CRMs commonly export, mapped to the template column names.
const headerAliases = {
  external_reference: ['external_reference', 'reference', 'crm_reference', 'crm_id', 'lead_id', 'lead_reference', 'id'],
  requirement_type: ['requirement_type', 'lead_type', 'type'],
  destinations: ['destinations', 'destination', 'route', 'cities'],
  country: ['country', 'country_code', 'destination_country'],
  travel_start_date: ['travel_start_date', 'start_date', 'check_in', 'from'],
  travel_end_date: ['travel_end_date', 'end_date', 'check_out', 'to'],
  travel_month: ['travel_month', 'month'],
  nights: ['nights'],
  adults: ['adults'],
  children: ['children', 'kids'],
  infants: ['infants'],
  child_ages: ['child_ages', 'children_ages', 'kids_ages'],
  group_type: ['group_type', 'trip_type'],
  hotel_category: ['hotel_category', 'star_category', 'stars'],
  room_count: ['room_count', 'rooms'],
  meal_plan: ['meal_plan', 'meals'],
  services: ['services'],
  budget_min: ['budget_min'],
  budget_max: ['budget_max'],
  budget_currency: ['budget_currency', 'currency'],
  response_deadline: ['response_deadline', 'deadline'],
  special_requests: ['special_requests', 'notes', 'remarks'],
};

export const importTemplateColumns = Object.keys(headerAliases);

const normalizeHeader = (header) => normalizeSearchText(header).replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
const optionKey = (value) => normalizeSearchText(value).replace(/[^a-z0-9]+/g, '');

// Accepts an option's code or its label ("half_board", "Half board", "half-board").
function matchOption(options, raw) {
  const key = optionKey(raw);
  return options.find((option) => optionKey(String(option.value)) === key || optionKey(option.label) === key)?.value;
}

function pickColumns(record) {
  const picked = {};
  for (const [key, aliases] of Object.entries(headerAliases)) {
    const column = aliases.find((alias) => record[alias] != null && String(record[alias]).trim() !== '');
    if (column) picked[key] = String(record[column]);
  }
  return picked;
}

const listOf = (value) => (value ?? '').split(/[;|,]/).map((item) => item.trim()).filter(Boolean);

function parseInteger(value, fallback = null) {
  if (value == null) return fallback;
  return /^\d+$/.test(value) ? Number(value) : Number.NaN;
}

// Major-unit amounts ("1,50,000" or "150000.50") to minor units of the currency.
function toMinor(value, currency) {
  if (value == null) return null;
  const cleaned = value.replace(/[\s,]/g, '');
  if (!/^\d+(\.\d+)?$/.test(cleaned)) return Number.NaN;
  let digits = 2;
  try {
    digits = new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits;
  } catch {
    return Number.NaN;
  }
  return Math.round(Number(cleaned) * 10 ** digits);
}

function nightsBetween(start, end) {
  return Math.round((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86400000);
}

// "Goa:3; Mumbai:2" or "Paris > Rome"; nights per stop are optional.
function parseStops(value) {
  return (value ?? '').split(/[;|>→]/).map((part) => part.trim()).filter(Boolean).map((part) => {
    const match = part.match(/^(.*?)\s*:\s*(\d{1,2})$/);
    return match ? { name: match[1].trim(), nights: Number(match[2]) } : { name: part, nights: null };
  });
}

// Resolves a stop by destination id, name or alias. Never guesses: more than one match is reported back.
async function resolveStopName(db, stop, countryCode) {
  if (uuidPattern.test(stop.name)) return { destinationId: stop.name.toLowerCase(), nights: stop.nights };
  const result = await db.query(
    `SELECT d.id, d.name, d.kind, d.country_code FROM destinations d
     WHERE d.active AND (d.search_name = $1 OR $1 = ANY(d.aliases)) AND ($2::text IS NULL OR d.country_code = $2)
     ORDER BY d.population DESC NULLS LAST, d.name LIMIT 6`,
    [normalizeSearchText(stop.name), countryCode],
  );
  let matches = result.rows;
  // A country and a place inside it can share a name (Singapore); the place is the more specific match.
  if (matches.length > 1) {
    const places = matches.filter((row) => row.kind !== 'country');
    if (places.length === 1 && matches.every((row) => row.kind !== 'country' || row.country_code === places[0].country_code)) matches = places;
  }
  if (!matches.length) return { error: `"${stop.name}" is not in the destination list${countryCode ? ` for ${countryCode}` : ''}.` };
  if (matches.length > 1) {
    const options = matches.map((row) => `${row.name} (${row.kind}, ${row.country_code})`).join('; ');
    return { error: `"${stop.name}" matches more than one destination: ${options}. Add a country code or use the destination ID.` };
  }
  return { destinationId: matches[0].id, nights: stop.nights };
}

function defaultDeadline() {
  return new Date(Date.now() + config.requestDeadline.defaultHours * hourMs).toISOString();
}

function deadlineFrom(value) {
  if (!value) return defaultDeadline();
  // A date alone means the end of that day in India time (the launch region).
  if (validDate(value)) return `${value}T23:59:00+05:30`;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : parsed.toISOString();
}

// Builds the same body the request form sends, then runs the shared validation.
async function buildRow(db, record) {
  const shape = rowSchema.safeParse(pickColumns(record));
  if (!shape.success) return { error: shape.error.issues[0]?.message ?? 'Check this row.' };
  const row = shape.data;
  const requirementType = row.requirement_type ? matchOption(requirementTypes, row.requirement_type)
    ?? ({ hotel: 'hotel_only', package: 'itinerary', tour: 'itinerary' })[optionKey(row.requirement_type)] : null;
  if (!requirementType) return { row, error: 'Set requirement_type to hotel_only or itinerary.' };
  const countryCode = row.country ? row.country.toUpperCase() : null;
  if (countryCode && !isCountryCode(countryCode)) return { row, error: 'Use a two-letter country code, for example IN.' };
  const stops = parseStops(row.destinations);
  if (!stops.length) return { row, error: 'Add at least one destination.' };
  const resolvedStops = [];
  for (const stop of stops) {
    const resolved = await resolveStopName(db, stop, countryCode);
    if (resolved.error) return { row, error: resolved.error };
    resolvedStops.push(resolved);
  }

  const services = listOf(row.services).map((item) => matchOption(serviceTypes, item) ?? item);
  if (!services.length && requirementType === 'hotel_only') services.push('hotel');
  const groupType = row.group_type ? matchOption(groupTypes, row.group_type) ?? row.group_type : 'other';
  const mealPlan = row.meal_plan ? matchOption(mealPlans, row.meal_plan) ?? row.meal_plan : null;
  const hotelCategory = row.hotel_category ? matchOption(hotelCategories, row.hotel_category) ?? row.hotel_category : null;
  const hasDates = Boolean(row.travel_start_date && row.travel_end_date);
  const nights = parseInteger(row.nights, hasDates && validDate(row.travel_start_date) && validDate(row.travel_end_date)
    ? nightsBetween(row.travel_start_date, row.travel_end_date) : null);
  const childAges = listOf(row.child_ages).map((age) => parseInteger(age));
  const budgetCurrency = row.budget_currency ? row.budget_currency.toUpperCase() : null;
  if ((row.budget_min || row.budget_max) && !budgetCurrency) return { row, error: 'Add budget_currency for the budget range.' };

  const body = {
    requirement_type: requirementType,
    destinations: resolvedStops.map((stop) => ({ destination_id: stop.destinationId, nights: stop.nights })),
    travel_start_date: row.travel_start_date,
    travel_end_date: row.travel_end_date,
    travel_month: hasDates ? null : row.travel_month,
    nights,
    adults: parseInteger(row.adults),
    children: parseInteger(row.children, 0),
    infants: parseInteger(row.infants, 0),
    child_ages: childAges,
    special_requests: row.special_requests,
    group_type: groupType,
    hotel_category: hotelCategory,
    room_count: parseInteger(row.room_count),
    meal_plan: mealPlan,
    services,
    budget_min_minor: toMinor(row.budget_min, budgetCurrency),
    budget_max_minor: toMinor(row.budget_max, budgetCurrency),
    budget_currency: budgetCurrency,
    response_deadline: deadlineFrom(row.response_deadline),
    visibility: 'open',
  };
  const input = validRequest(body);
  if (input.error) return { row, error: input.error };
  const resolved = await resolveStops(db, input.requirementType, input.stops);
  if (resolved.error) return { row, error: resolved.error };
  return { row, input, destinations: resolved.rows };
}

function rowSummary(input, destinations) {
  return {
    requirementType: input.requirementType,
    route: routeLabel(destinations.map((destination, index) => ({ name: destination.name, nights: input.stops[index].nights }))),
    dates: input.travelStartDate ? `${input.travelStartDate} - ${input.travelEndDate}` : input.travelMonth,
    nights: input.nights,
    travelers: travellersText(input.adults, input.children, input.infants),
    responseDeadline: input.responseDeadline.toISOString(),
  };
}

export function parseImportCsv(csvText) {
  let records;
  try {
    records = parse(csvText, { columns: (header) => header.map(normalizeHeader), skip_empty_lines: true, trim: true, bom: true, relax_column_count: true });
  } catch (error) {
    return { error: `The file is not valid CSV: ${error.message}` };
  }
  if (!records.length) return { error: 'The file has no lead rows under the header.' };
  if (records.length > MAX_IMPORT_ROWS) return { error: `Import at most ${MAX_IMPORT_ROWS} leads at a time.` };
  return { records };
}

// Checks every row; rows whose CRM reference was already imported (or repeats in the file) are skipped, not errors.
export async function previewRequestImport(db, organizationId, records) {
  const rows = [];
  const seen = new Set();
  for (const [index, record] of records.entries()) {
    const line = index + 2;
    const built = await buildRow(db, record);
    const externalReference = built.row?.external_reference ?? null;
    if (built.error) {
      rows.push({ line, externalReference, status: 'invalid', message: built.error });
      continue;
    }
    const summary = rowSummary(built.input, built.destinations);
    if (externalReference) {
      const key = externalReference.toLowerCase();
      const existing = await db.query(
        'SELECT request_code FROM marketplace_requests WHERE agency_organization_id = $1 AND LOWER(external_reference) = $2',
        [organizationId, key],
      );
      if (seen.has(key) || existing.rowCount) {
        rows.push({ line, externalReference, status: 'duplicate', message: existing.rowCount ? `Already imported as ${existing.rows[0].request_code}.` : 'This reference appears earlier in the file.', ...summary });
        continue;
      }
      seen.add(key);
    }
    rows.push({ line, externalReference, status: 'ready', message: null, ...summary, input: built.input, destinations: built.destinations });
  }
  return rows;
}

export const publicImportRow = ({ input: _input, destinations: _destinations, ...row }) => row;

export function importTotals(rows) {
  return {
    rows: rows.length,
    ready: rows.filter((row) => row.status === 'ready').length,
    duplicates: rows.filter((row) => row.status === 'duplicate').length,
    invalid: rows.filter((row) => row.status === 'invalid').length,
  };
}

// Inserts the ready rows as drafts inside the caller's transaction.
export async function insertImportedDrafts(client, organizationId, rows) {
  const created = [];
  for (const row of rows.filter((item) => item.status === 'ready')) {
    const { input, destinations } = row;
    const id = randomUUID();
    const requestCode = `LX-${randomBytes(4).toString('hex').toUpperCase()}`;
    await client.query(
      `INSERT INTO marketplace_requests (
         id, request_code, agency_organization_id, destination, destination_country,
         travel_start_date, travel_end_date, travel_month, nights, adults, children, infants,
         group_type, hotel_category, room_count, meal_plan, services,
         budget_min_minor, budget_max_minor, budget_currency, response_deadline, visibility, destination_id,
         requirement_type, child_ages, special_requests, external_reference, imported_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, NOW())`,
      [id, requestCode, organizationId, destinations[0].name, destinations[0].country_code,
        input.travelStartDate, input.travelEndDate, input.travelMonth, input.nights, input.adults,
        input.children, input.infants, input.groupType, input.hotelCategory, input.roomCount,
        input.mealPlan, input.services, input.budgetMin, input.budgetMax, input.budgetCurrency,
        input.responseDeadline, input.visibility, destinations[0].id, input.requirementType, input.childAges, input.specialRequests,
        row.externalReference],
    );
    await replaceStops(client, id, input.stops);
    created.push({ id, requestCode, line: row.line, externalReference: row.externalReference });
  }
  return created;
}
