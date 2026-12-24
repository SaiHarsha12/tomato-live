const { sendError } = require('./errors');

/**
 * Redis-backed fixed-window rate limiter.
 * Uses a single pipeline (INCR + PEXPIRE) compatible with real Redis / ioredis
 * and returns 429 in the standard error format when exceeded.
 *
 * Defaults to 2000 req / 60s per IP so the 100-rider simulator and 5-second
 * GPS pings are never throttled during normal/eval runs.
 */
function createRateLimiter({
  redis,
  windowMs = 60_000,
  max = 2000,
  keyPrefix = 'rl:',
} = {}) {
  return async (req, res, next) => {
    if (!redis || typeof redis.pipeline !== 'function') {
      return next();
    }

    const clientId = req.ip || req.socket?.remoteAddress || 'unknown';
    const windowBucket = Math.floor(Date.now() / windowMs);
    const key = `${keyPrefix}${clientId}:${windowBucket}`;

    try {
      const pipeline = redis.pipeline();
      pipeline.incr(key);
      pipeline.pexpire(key, windowMs);
      const results = await pipeline.exec();

      if (!Array.isArray(results) || !results[0]) {
        throw new Error('Unexpected Redis pipeline response');
      }
      const [incrErr, rawCount] = results[0];
      if (incrErr) {
        throw incrErr;
      }

      const count = Number(rawCount);
      if (!Number.isFinite(count)) {
        throw new Error(`Invalid rate-limit counter value: ${rawCount}`);
      }

      res.setHeader('X-RateLimit-Limit', String(max));
      res.setHeader('X-RateLimit-Remaining', String(Math.max(max - count, 0)));

      if (count > max) {
        const retryAfterSec = Math.max(1, Math.ceil(windowMs / 1000));
        res.setHeader('Retry-After', String(retryAfterSec));
        return sendError(res, 429, 'RATE_LIMITED', 'Too many requests; please try again later', [
          { limit: max, window_ms: windowMs, retry_after_seconds: retryAfterSec },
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

module.exports = { createRateLimiter };
