import { randomUUID } from 'node:crypto';

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{8,100}$/;

/** Assigns a correlation id (accepting a well-formed inbound X-Request-Id) and echoes it back. */
export function requestId() {
  return (request, response, next) => {
    const inbound = request.get('x-request-id');
    request.id = inbound && REQUEST_ID_PATTERN.test(inbound) ? inbound : randomUUID();
    response.setHeader('x-request-id', request.id);
    next();
  };
}

/**
 * Conservative security headers for a JSON API. The API never serves HTML, so the CSP denies
 * everything; downloads served by the local storage connector set their own content type.
 */
export function securityHeaders({ hsts = false } = {}) {
  return (_request, response, next) => {
    response.setHeader('x-content-type-options', 'nosniff');
    response.setHeader('x-frame-options', 'DENY');
    response.setHeader('referrer-policy', 'no-referrer');
    response.setHeader('cross-origin-opener-policy', 'same-origin');
    response.setHeader('cross-origin-resource-policy', 'same-site');
    response.setHeader('permissions-policy', 'camera=(), microphone=(), geolocation=(), payment=()');
    response.setHeader('content-security-policy', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'");
    if (hsts) response.setHeader('strict-transport-security', 'max-age=31536000; includeSubDomains');
    next();
  };
}

/** Never cache authenticated API responses in shared caches. */
export function noStore() {
  return (_request, response, next) => {
    response.setHeader('cache-control', 'no-store');
    next();
  };
}

/**
 * CORS for an explicitly allowed list of origins only (credentials included). When the list is
 * empty no CORS headers are sent, which is right when the frontend reaches the API through a
 * same-origin proxy.
 */
export function cors({ allowedOrigins = [] } = {}) {
  const allowed = new Set(allowedOrigins);
  return (request, response, next) => {
    const origin = request.get('origin');
    if (!origin || !allowed.has(origin)) {
      if (request.method === 'OPTIONS' && origin) return response.status(403).end();
      return next();
    }
    response.setHeader('access-control-allow-origin', origin);
    response.setHeader('access-control-allow-credentials', 'true');
    response.setHeader('vary', 'Origin');
    if (request.method === 'OPTIONS') {
      response.setHeader('access-control-allow-methods', 'GET,POST,PUT,PATCH,DELETE');
      response.setHeader('access-control-allow-headers', 'content-type,x-csrf-token,x-request-id,authorization');
      response.setHeader('access-control-max-age', '600');
      return response.status(204).end();
    }
    response.setHeader('access-control-expose-headers', 'x-request-id');
    return next();
  };
}

/** Logs one line per completed request with method, route, status and duration (no bodies). */
export function accessLog(logger) {
  return (request, response, next) => {
    const started = process.hrtime.bigint();
    response.on('finish', () => {
      const durationMs = Number(process.hrtime.bigint() - started) / 1e6;
      const level = response.statusCode >= 500 ? 'error' : response.statusCode >= 400 ? 'warn' : 'debug';
      logger[level]('http_request', {
        requestId: request.id,
        method: request.method,
        // Path only: query strings can carry tokens.
        path: request.originalUrl.split('?')[0],
        status: response.statusCode,
        durationMs: Math.round(durationMs),
      });
    });
    next();
  };
}
