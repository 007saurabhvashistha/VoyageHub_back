// Bounded list reads. Lists that used to return every row keep their response shape: they gain optional
// ?limit= and ?offset= parameters with a generous default, and an X-Next-Offset header when more rows exist.
// Invalid values fall back to the defaults instead of failing, so existing clients behave as before.
export const listDefaults = { defaultLimit: 500, maxLimit: 1000, maxOffset: 100000 };

function wholeNumber(value) {
  if (typeof value !== 'string' || !/^\d{1,9}$/.test(value)) return null;
  return Number(value);
}

export function listWindow(query = {}, { defaultLimit = listDefaults.defaultLimit, maxLimit = listDefaults.maxLimit, maxOffset = listDefaults.maxOffset } = {}) {
  const requestedLimit = wholeNumber(query.limit);
  const requestedOffset = wholeNumber(query.offset);
  const limit = requestedLimit && requestedLimit >= 1 ? Math.min(requestedLimit, maxLimit) : defaultLimit;
  const offset = requestedOffset != null ? Math.min(requestedOffset, maxOffset) : 0;
  return { limit, offset };
}

// Appends LIMIT/OFFSET placeholders after the given values; fetches one extra row to detect a next page.
export function windowedQuery(sql, values, { limit, offset }) {
  const next = values.length + 1;
  return [`${sql} LIMIT $${next} OFFSET $${next + 1}`, [...values, limit + 1, offset]];
}

// Drops the probe row and advertises the next offset when the list continues.
export function pageRows(response, rows, { limit, offset }) {
  if (rows.length <= limit) return rows;
  response.set('X-Next-Offset', String(offset + limit));
  return rows.slice(0, limit);
}
