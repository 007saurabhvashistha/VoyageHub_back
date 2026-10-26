import { randomUUID } from 'node:crypto';
import cors from 'cors';
import helmet from 'helmet';

export function applyHttpSecurity(app, { allowedOrigins = [], trustedProxies = [] } = {}) {
  if (trustedProxies.length) app.set('trust proxy', trustedProxies);
  app.use(helmet({
    contentSecurityPolicy: {
      directives: { defaultSrc: ["'self'"], scriptSrc: ["'self'"], frameAncestors: ["'none'"], objectSrc: ["'none'"], baseUri: ["'self'"] },
    },
    frameguard: { action: 'deny' },
    strictTransportSecurity: { maxAge: 31536000, includeSubDomains: true },
    referrerPolicy: { policy: 'no-referrer' },
  }));
  app.use((request, response, next) => {
    request.correlationId = randomUUID();
    response.set('X-Correlation-ID', request.correlationId);
    response.set('Cache-Control', 'no-store');
    const sendJson = response.json;
    response.json = function (body) {
      if (this.statusCode >= 400 && body && typeof body === 'object' && !Array.isArray(body)) {
        body = { ...body, correlationId: request.correlationId };
        if (this.statusCode >= 500 && body.error) {
          body.error = { code: body.error.code ?? 'INTERNAL_ERROR', message: 'The request could not be completed.' };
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
  app.use(cors({
    origin(origin, callback) { callback(null, Boolean(origin && allowedOrigins.includes(origin))); },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-CSRF-Token', 'X-Requested-With'],
    exposedHeaders: ['X-Correlation-ID', 'RateLimit', 'RateLimit-Policy', 'Retry-After'],
  }));
}

export function logRequestFailure(logger, request, error, status) {
  const category = error instanceof SyntaxError ? 'invalid_json' : error.type === 'entity.too.large' ? 'payload_limit' : 'internal_failure';
  const databaseCode = typeof error.code === 'string' && /^[0-9]{2}[A-Z0-9]{3}$/.test(error.code) ? error.code : undefined;
  const route = typeof request.route?.path === 'string' ? request.route.path : 'middleware';
  logger.error('API request failed.', { correlationId: request.correlationId, status, category, databaseCode, route });
}