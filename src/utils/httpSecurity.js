import { randomUUID } from 'node:crypto';
import corsMiddleware from 'cors';
import helmet from 'helmet';

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{8,100}$/;

export function requestId() {
  return (request, response, next) => {
    const inbound = request.get('x-request-id');
    request.id = inbound && REQUEST_ID_PATTERN.test(inbound) ? inbound : randomUUID();
    response.setHeader('x-request-id', request.id);
    next();
  };
}

export function securityHeaders({ hsts = false } = {}) {
  return (_request, response, next) => {
    response.setHeader('x-content-type-options', 'nosniff');
    response.setHeader('x-frame-options', 'DENY');
    response.setHeader('referrer-policy', 'no-referrer');
    response.setHeader('cross-origin-opener-policy', 'same-origin');
    response.setHeader('cross-origin-resource-policy', 'same-site');
    response.setHeader('permissions-policy', 'camera=(), microphone=(), geolocation=(), payment=()');
    response.setHeader('content-security-policy', "default-src 'none'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'");
    if (hsts) response.setHeader('strict-transport-security', 'max-age=31536000; includeSubDomains');
    next();
  };
}

export function noStore() {
  return (_request, response, next) => {
    response.setHeader('cache-control', 'no-store');
    next();
  };
}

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

export function accessLog(logger, { queryCount = false } = {}) {
  return (request, response, next) => {
    const started = process.hrtime.bigint();
    response.on('finish', () => {
      const durationMs = Number(process.hrtime.bigint() - started) / 1e6;
      const level = response.statusCode >= 500 ? 'error' : response.statusCode >= 400 ? 'warn' : 'debug';
      logger[level]('http_request', {
        requestId: request.id,
        method: request.method,
        path: request.originalUrl.split('?')[0],
        status: response.statusCode,
        durationMs: Math.round(durationMs),
        // Set by requestMetrics(): time spent waiting on the database and, when enabled, the query count.
        ...(request.metrics ? { dbMs: Math.round(request.metrics.dbMs * 10) / 10 } : {}),
        ...(request.metrics && queryCount ? { dbQueries: request.metrics.dbQueries } : {}),
      });
    });
    next();
  };
}

export function applyHttpSecurity(app, { allowedOrigins = [], trustedProxies = [], trustProxyHops = 0 } = {}) {
  if (trustProxyHops > 0) app.set('trust proxy', trustProxyHops);
  else if (trustedProxies.length) app.set('trust proxy', trustedProxies);
  app.use(helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'none'"], scriptSrc: ["'self'"], styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'https:', 'data:', 'blob:'], fontSrc: ["'self'"], connectSrc: ["'self'"],
        frameAncestors: ["'none'"], objectSrc: ["'none'"], baseUri: ["'self'"], formAction: ["'self'"],
        upgradeInsecureRequests: [],
      },
    },
    frameguard: { action: 'deny' },
    strictTransportSecurity: { maxAge: 31536000, includeSubDomains: true },
    referrerPolicy: { policy: 'no-referrer' },
  }));
  app.use((request, response, next) => {
    request.correlationId = request.id ?? randomUUID();
    response.set('X-Correlation-ID', request.correlationId);
    response.set('X-Request-ID', request.correlationId);
    response.set('Cache-Control', 'no-store');
    const sendJson = response.json;
    response.json = function (body) {
      if (this.statusCode >= 400 && body && typeof body === 'object' && !Array.isArray(body)) {
        body = { ...body, correlationId: request.correlationId };
        if (this.statusCode >= 500 && body.error) {
          body.error = {
            code: body.error.code ?? 'INTERNAL_ERROR',
            message: 'The request could not be completed.',
            ...(body.error.requestId ? { requestId: body.error.requestId } : {}),
          };
        }
      }
      return sendJson.call(this, body);
    };
    const origin = request.get('origin');
    if (origin && !allowedOrigins.includes(origin)) {
      return response.status(403).json({ error: { code: 'ORIGIN_NOT_ALLOWED', message: 'This request origin is not allowed.' } });
    }
    return next();
  });
  app.use(corsMiddleware({
    origin(origin, callback) { callback(null, Boolean(origin && allowedOrigins.includes(origin))); },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-CSRF-Token', 'X-Request-Id', 'X-Requested-With'],
    exposedHeaders: ['X-Correlation-ID', 'X-Request-ID', 'RateLimit', 'RateLimit-Policy', 'Retry-After', 'Server-Timing', 'X-Next-Offset'],
  }));
}

export function logRequestFailure(logger, request, error, status) {
  const category = error instanceof SyntaxError ? 'invalid_json' : error.type === 'entity.too.large' ? 'payload_limit' : 'internal_failure';
  const databaseCode = typeof error.code === 'string' && /^[0-9]{2}[A-Z0-9]{3}$/.test(error.code) ? error.code : undefined;
  const route = typeof request.route?.path === 'string' ? request.route.path : 'middleware';
  logger.error('API request failed.', { correlationId: request.correlationId, requestId: request.id, status, category, databaseCode, route });
}

// Database failures a client can retry: lost or refused connections, pool exhaustion, statement timeouts,
// server shutdown, serialization failures and deadlocks. They map to 503 with Retry-After; any other
// database error stays a 500. Neither response contains database details.
const transientSqlStates = new Set(['57014', '57P01', '57P02', '57P03', '53300', '40001', '40P01']);
const transientNetworkCodes = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN']);

export function isTransientDatabaseError(error) {
  if (!error || typeof error !== 'object') return false;
  const code = typeof error.code === 'string' ? error.code : '';
  if (transientSqlStates.has(code) || code.startsWith('08') || transientNetworkCodes.has(code)) return true;
  const message = typeof error.message === 'string' ? error.message : '';
  return /^(timeout exceeded when trying to connect|Connection terminated)/.test(message);
}
