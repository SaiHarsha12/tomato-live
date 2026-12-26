const crypto = require('node:crypto');

/**
 * Minimal structured JSON request logger.
 * Uses only Node built-ins so there is no extra logging dependency to maintain.
 */
function requestLogger(req, res, next) {
  const start = Date.now();
  const requestId = req.get('x-request-id') || crypto.randomUUID();
  req.requestId = requestId;
  req.timings = { authMs: 0, redisMs: 0, dbMs: 0 };
  req.addTiming = (bucket, ms) => {
    if (req.timings && Object.hasOwn(req.timings, bucket)) {
      req.timings[bucket] += Math.round(ms * 100) / 100;
    }
  };
  res.setHeader('x-request-id', requestId);

  res.on('finish', () => {
    const entry = {
      level: res.statusCode >= 500 ? 'error' : 'info',
      time: new Date().toISOString(),
      requestId,
      method: req.method,
      path: req.originalUrl,
      status: res.statusCode,
      durationMs: Date.now() - start,
    };
    if (process.env.TIMING_LOGS === 'true') {
      entry.timings = req.timings;
    }
    console.log(JSON.stringify(entry));
  });

  next();
}

module.exports = { requestLogger };
