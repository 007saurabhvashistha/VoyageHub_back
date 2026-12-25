import { Router } from 'express';
import { loadSession, requireActiveAccount, requireCsrf, requireMfaForPlatformAdmin } from './auth.routes.js';
import { config } from '../config/index.js';
import { createRateLimiter } from '../utils/rateLimit.js';
import { createAviatCrmItinerary } from '../services/aviatCrm.js';
import { registerSellerRoutes } from './marketplace/sellers.routes.js';
import { registerRequestQueryRoutes } from './marketplace/requestQueries.routes.js';
import { registerRequestTemplateRoutes } from './marketplace/requestTemplates.routes.js';
import { registerRequestMessageRoutes } from './marketplace/requestMessages.routes.js';
import { registerRequestLifecycleRoutes } from './marketplace/requestLifecycle.routes.js';
import { registerOfferSubmissionRoutes } from './marketplace/offerSubmission.routes.js';
import { registerOfferRoutes } from './marketplace/offers.routes.js';
import { registerNegotiationRoutes } from './marketplace/negotiations.routes.js';
import { registerAwardRoutes } from './marketplace/awards.routes.js';
import { registerReportRoutes } from './marketplace/reports.routes.js';
import { registerHotelBlockedDateRoutes } from './marketplace/hotelBlockedDates.routes.js';
import { registerRequestImportRoutes } from './marketplace/requestImport.routes.js';

export function createMarketplaceRouter({ pool, storage = null, comparisonRateFetch = globalThis.fetch, crmItineraryCreate = createAviatCrmItinerary, marketplaceReadRateLimit = config.rateLimits.marketplaceRead }) {
  const router = Router();
  const reportLimiter = createRateLimiter(config.rateLimits.report, 'Too many reports. Try again later.');
  const marketplaceReadLimiter = createRateLimiter(marketplaceReadRateLimit, 'Too many marketplace reads. Try again shortly.', {
    keyGenerator: (request) => request.auth.organization_id,
  });
  // Write limiters are keyed per user so one member cannot exhaust an organization's allowance.
  const writeLimiter = createRateLimiter(config.rateLimits.marketplaceWrite, 'Too many saves. Try again shortly.', {
    keyGenerator: (request) => request.auth.user_id,
  });
  const messageLimiter = createRateLimiter(config.rateLimits.message, 'Too many messages. Try again shortly.', {
    keyGenerator: (request) => request.auth.user_id,
  });
  router.use((request, response, next) => loadSession(pool, request, response, next));
  router.use(requireMfaForPlatformAdmin);
  router.use((request, response, next) => requireActiveAccount(pool, request, response, next));
  router.use((request, response, next) => request.method === 'GET' ? marketplaceReadLimiter(request, response, next) : next());
  router.use((request, response, next) => request.method === 'GET' ? next() : requireCsrf(request, response, next));

  // Registration order matters: every group adds its routes to this one router in the original order.
  const deps = { pool, storage, comparisonRateFetch, crmItineraryCreate, reportLimiter, writeLimiter, messageLimiter };
  registerSellerRoutes(router, deps);
  registerRequestQueryRoutes(router, deps);
  registerRequestTemplateRoutes(router, deps);
  registerRequestMessageRoutes(router, deps);
  registerRequestLifecycleRoutes(router, deps);
  registerOfferSubmissionRoutes(router, deps);
  registerOfferRoutes(router, deps);
  registerNegotiationRoutes(router, deps);
  registerAwardRoutes(router, deps);
  registerReportRoutes(router, deps);
  registerHotelBlockedDateRoutes(router, deps);
  registerRequestImportRoutes(router, deps);

  return router;
}
