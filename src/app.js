const express = require('express');
const swaggerUi = require('swagger-ui-express');
const { openapiSpec } = require('./docs/openapi');
const { requestLogger } = require('./lib/logger');
const { createRateLimiter } = require('./lib/rateLimit');
const { notFoundHandler, errorHandler, sendError } = require('./lib/errors');
const { createAuthRouter } = require('./modules/auth/router');
const { createEvalRouter } = require('./modules/eval/router');
const { createOrdersRouter } = require('./modules/orders/router');
const { createPaymentsRouter } = require('./modules/payments/router');
const { createRidersRouter } = require('./modules/riders/router');
const { createDispatchRouter } = require('./modules/dispatch/router');
const { createTrackingRouter } = require('./modules/tracking/router');
const { createSupportRouter } = require('./modules/support/router');

/**
 * Build the Express app with injected dependencies so tests can run
 * without requiring live Postgres or Redis connections.
 */
function createApp({
  pool,
  redis,
  createSubscriber,
  dispatchQueue,
  trackingConfig = {},
  rateLimitConfig = {},
  llmConfig = {},
  llmClient,
  jwtSecret = 'test-secret-that-is-at-least-32-chars-long',
  jwtExpiresIn = '1d',
  webhookSecret = 'test-webhook-secret-at-least-16-chars',
  enableEval = false,
  now = () => Date.now(),
  checkPostgres,
  checkRedis,
} = {}) {
  const app = express();
  // Trust the first proxy hop (e.g. Render) so req.ip reflects the real client IP for rate limiting.
  app.set('trust proxy', 1);

  app.use(requestLogger);

  // Mount raw body parser strictly for payment webhooks BEFORE express.json()
  // so HMAC verification always runs on the exact bytes received over the wire.
  app.use('/api/payments/webhook', express.raw({ type: '*/*', limit: '1mb' }));

  app.use(express.json({ limit: '1mb' }));

  // Unprefixed operational routes
  app.get('/health', async (_req, res) => {
    const checks = {
      postgres: 'ok',
      redis: 'ok',
    };
    const details = [];

    try {
      if (checkPostgres) await checkPostgres();
      details.push({ service: 'postgres', status: 'ok' });
    } catch (err) {
      checks.postgres = 'error';
      details.push({ service: 'postgres', status: 'error', message: err.message });
    }

    try {
      if (checkRedis) await checkRedis();
      details.push({ service: 'redis', status: 'ok' });
    } catch (err) {
      checks.redis = 'error';
      details.push({ service: 'redis', status: 'error', message: err.message });
    }

    if (checks.postgres !== 'ok' || checks.redis !== 'ok') {
      return sendError(res, 503, 'SERVICE_UNAVAILABLE', 'One or more dependencies are unavailable', details);
    }

    return res.status(200).json({ status: 'ok', checks });
  });

  app.use('/docs', swaggerUi.serve, swaggerUi.setup(openapiSpec));
  app.get('/docs.json', (_req, res) => res.json(openapiSpec));

  // All API module routers mounted under /api (protected by Redis rate limiter)
  app.use(
    '/api',
    createRateLimiter({
      redis,
      jwtSecret,
      windowMs: rateLimitConfig.windowMs,
      max: rateLimitConfig.max,
      ipMax: rateLimitConfig.ipMax,
      keyPrefix: rateLimitConfig.keyPrefix,
    }),
  );

  app.use('/api/auth', createAuthRouter({ pool, jwtSecret, jwtExpiresIn }));
  app.use('/api/eval', createEvalRouter({ pool, redis, jwtSecret, jwtExpiresIn, enableEval }));
  app.use(
    '/api/orders',
    createOrdersRouter({ pool, redis, createSubscriber, jwtSecret, dispatchQueue, trackingConfig, now }),
  );
  app.use('/api/riders', createRidersRouter({ pool, redis, jwtSecret, now }));
  app.use('/api/payments', createPaymentsRouter({ pool, webhookSecret }));
  app.use('/api/dispatch', createDispatchRouter());
  app.use('/api/tracking', createTrackingRouter());
  app.use(
    '/api/support',
    createSupportRouter({ pool, redis, jwtSecret, llmConfig, llmClient, trackingConfig, now }),
  );

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

module.exports = { createApp };
