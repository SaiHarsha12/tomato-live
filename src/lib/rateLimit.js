const { sendError } = require('./errors');
const { verifyToken } = require('./auth');

const EXEMPT_PATHS = new Set([
  '/health',
  '/api/eval/actors',
  '/api/payments/webhook',
]);

function normalizePath(req) {
  const full = req.originalUrl || req.url || '';
  const qIdx = full.indexOf('?');
  const pathOnly = qIdx === -1 ? full : full.slice(0, qIdx);
  return pathOnly.length > 1 ? pathOnly.replace(/\/+$/, '') : pathOnly;
}

/**
 * Extract authenticated user id (`sub`) from Bearer JWT for rate-limit bucketing only.
 * Actual auth enforcement still happens in `requireAuth` middleware on each route.
 */
function extractUserIdFromHeader(req, jwtSecret) {
  if (!jwtSecret) return null;
  const header = req.get('authorization');
  if (!header || !header.startsWith('Bearer ')) return null;
  const token = header.slice('Bearer '.length).trim();
  if (!token) return null;
  try {
    const payload = verifyToken(token, jwtSecret);
    return payload && payload.sub ? String(payload.sub) : null;
  } catch (_err) {
    return null;
  }
}

/**
 * Redis-backed fixed-window rate limiter:
 * - Exempts /health, /api/eval/actors, and /api/payments/webhook.
 * - Authenticated requests are keyed by JWT `sub` (default 600 req / 60s per user).
 * - Unauthenticated requests are keyed by IP with a higher limit (default 2000 req / 60s per IP).
 *
 * Uses a single INCR per request in steady state, and only sends PEXPIRE when count === 1
 * (halving Redis ops/sec compared to calling INCR + PEXPIRE on every request).
 */
function createRateLimiter({
  redis,
  jwtSecret,
  windowMs = 60_000,
  max = 600,
  ipMax = 2000,
  keyPrefix = 'rl:',
} = {}) {
  return async (req, res, next) => {
    const reqPath = normalizePath(req);
    if (EXEMPT_PATHS.has(reqPath)) {
      return next();
    }

    if (!redis || typeof redis.incr !== 'function') {
      return next();
    }

    const userId = extractUserIdFromHeader(req, jwtSecret);
    const isAuthenticated = Boolean(userId);
    const bucketLimit = isAuthenticated ? max : ipMax;
    const clientKey = isAuthenticated
      ? `user:${userId}`
      : `ip:${req.ip || req.socket?.remoteAddress || 'unknown'}`;

    const windowBucket = Math.floor(Date.now() / windowMs);
    const key = `${keyPrefix}${clientKey}:${windowBucket}`;

    try {
      const tRedis = performance.now();
      const count = Number(await redis.incr(key));
      if (!Number.isFinite(count)) {
        throw new Error(`Invalid rate-limit counter value: ${count}`);
      }

      // Only set expiry on the first hit in this window bucket to save 1 Redis op per request.
      if (count === 1 && typeof redis.pexpire === 'function') {
        await redis.pexpire(key, windowMs);
      }
      req.addTiming?.('redisMs', performance.now() - tRedis);

      res.setHeader('X-RateLimit-Limit', String(bucketLimit));
      res.setHeader('X-RateLimit-Remaining', String(Math.max(bucketLimit - count, 0)));

      if (count > bucketLimit) {
        const retryAfterSec = Math.max(1, Math.ceil(windowMs / 1000));
        res.setHeader('Retry-After', String(retryAfterSec));
        return sendError(res, 429, 'RATE_LIMITED', 'Too many requests; please try again later', [
          {
            scope: isAuthenticated ? 'user' : 'ip',
            limit: bucketLimit,
            window_ms: windowMs,
            retry_after_seconds: retryAfterSec,
          },
        ]);
      }

      return next();
    } catch (err) {
      // Fail open on transient Redis errors so rate limiting never causes a full outage.
      console.error(
        JSON.stringify({ level: 'error', component: 'rate-limit', message: err.message }),
      );
      return next();
    }
  };
}

module.exports = { createRateLimiter, EXEMPT_PATHS };
