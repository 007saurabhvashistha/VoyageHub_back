// In-process cache for hot, rarely changing reads (platform settings, current legal documents,
// destination pickers). It is opt-in per database pool: src/server.js enables it for the API's pool,
// while tests and scripts that build an app on their own pool read straight from the database.
//
// Correctness rules:
// - Only reads through an enabled pool are cached. Reads through a transaction client always hit
//   the database, so checks inside a transaction see committed data.
// - Writers call invalidateReadCache(namespace) after they commit. A load that was in flight when
//   the namespace was invalidated is never reused, so a write is visible to the next read in this process.
// - Other API instances see a change after the TTL at the latest (default 30 s, READ_CACHE_TTL_MS).
const pools = new WeakMap();
const generations = new Map();

function generationOf(namespace) {
  return generations.get(namespace) ?? 0;
}

export function readCacheTtlFromEnv(env = process.env) {
  const value = Number(env.READ_CACHE_TTL_MS ?? 30000);
  return Number.isFinite(value) && value >= 0 ? Math.min(value, 3600000) : 30000;
}

export function enableReadCache(pool, { ttlMs = readCacheTtlFromEnv() } = {}) {
  if (!pool || !(ttlMs > 0)) return;
  pools.set(pool, { ttlMs, entries: new Map() });
}

export function disableReadCache(pool) {
  pools.delete(pool);
}

export function readCacheEnabled(db) {
  return Boolean(db && pools.has(db));
}

export function invalidateReadCache(...namespaces) {
  for (const namespace of namespaces) generations.set(namespace, generationOf(namespace) + 1);
}

// Returns load(db) from the cache when db is an enabled pool and the entry is fresh; otherwise calls load(db).
// Concurrent callers share one in-flight load. Callers must treat the cached value as read-only.
export async function cachedRead(db, namespace, key, load, { ttlMs } = {}) {
  const cache = db ? pools.get(db) : null;
  if (!cache) return load(db);
  const cacheKey = `${namespace}\u0000${key}`;
  const now = Date.now();
  const entry = cache.entries.get(cacheKey);
  if (entry && entry.generation === generationOf(namespace) && entry.expiresAt > now) return entry.promise;
  const fresh = { generation: generationOf(namespace), expiresAt: now + (ttlMs ?? cache.ttlMs), promise: null };
  fresh.promise = Promise.resolve().then(() => load(db));
  cache.entries.set(cacheKey, fresh);
  fresh.promise.catch(() => {
    if (cache.entries.get(cacheKey) === fresh) cache.entries.delete(cacheKey);
  });
  return fresh.promise;
}
