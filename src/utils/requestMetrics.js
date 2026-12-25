import { AsyncLocalStorage } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';

// Per-request timing: total time in the Node process and time spent waiting on the database.
// The store follows the request through promises, so pool queries made while handling a request
// are attributed to it. Background jobs run outside any request and are not measured.
const storage = new AsyncLocalStorage();
const instrumented = Symbol('voyagehub.instrumentedDb');

export function requestMetricsSettings(env = process.env) {
  const production = (env.NODE_ENV ?? 'production') === 'production';
  return {
    // Server-Timing is on by default (production too) so latency can be read in the browser's network panel.
    serverTiming: !['off', 'false', '0'].includes(String(env.SERVER_TIMING ?? '').trim().toLowerCase()),
    // Query counts help find N+1 patterns. Off in production unless asked for.
    queryCount: !production || ['1', 'true', 'on'].includes(String(env.PERF_QUERY_COUNT ?? '').trim().toLowerCase()),
  };
}

export function currentRequestMetrics() {
  return storage.getStore() ?? null;
}

function track(run) {
  const store = storage.getStore();
  if (!store) return run();
  const started = performance.now();
  store.dbQueries += 1;
  let result;
  try {
    result = run();
  } catch (error) {
    store.dbMs += performance.now() - started;
    throw error;
  }
  if (result && typeof result.then === 'function') {
    return result.then(
      (value) => { store.dbMs += performance.now() - started; return value; },
      (error) => { store.dbMs += performance.now() - started; throw error; },
    );
  }
  store.dbMs += performance.now() - started;
  return result;
}

function instrumentQueryable(target) {
  if (!target || typeof target.query !== 'function' || target[instrumented]) return target;
  const query = target.query;
  target.query = function instrumentedQuery(...args) {
    // Callback-style calls are passed through untouched.
    if (typeof args.at(-1) === 'function') return query.apply(this, args);
    return track(() => query.apply(this, args));
  };
  Object.defineProperty(target, instrumented, { value: true });
  return target;
}

// Wraps pool.query and the query method of clients from pool.connect(). Safe to call more than once.
export function instrumentDatabase(pool) {
  if (!pool || pool[instrumented]) return pool;
  instrumentQueryable(pool);
  if (typeof pool.connect === 'function') {
    const connect = pool.connect;
    pool.connect = function instrumentedConnect(...args) {
      if (typeof args.at(-1) === 'function') return connect.apply(this, args);
      return Promise.resolve(connect.apply(this, args)).then((client) => instrumentQueryable(client));
    };
  }
  return pool;
}

function formatMs(value) {
  return Math.round(value * 10) / 10;
}

export function serverTimingValue(store, { queryCount = false } = {}) {
  const total = performance.now() - store.started;
  const db = queryCount ? `db;dur=${formatMs(store.dbMs)};desc="${store.dbQueries} queries"` : `db;dur=${formatMs(store.dbMs)}`;
  return `${db}, total;dur=${formatMs(total)}`;
}

export function requestMetrics({ serverTiming = true, queryCount = false } = {}) {
  return (request, response, next) => {
    const store = { started: performance.now(), dbMs: 0, dbQueries: 0 };
    request.metrics = store;
    if (serverTiming) {
      const writeHead = response.writeHead;
      response.writeHead = function writeHeadWithTiming(...args) {
        if (!this.headersSent && !this.getHeader('server-timing')) {
          this.setHeader('server-timing', serverTimingValue(store, { queryCount }));
        }
        return writeHead.apply(this, args);
      };
    }
    storage.run(store, next);
  };
}
