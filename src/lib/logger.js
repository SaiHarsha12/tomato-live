const crypto = require('node:crypto');

/**
 * Minimal structured JSON request logger.
 * Uses only Node built-ins so there is no extra logging dependency to maintain.
 */
function requestLogger(req, res, next) {
  const start = Date.now();
  const requestId = req.get('x-request-id') || crypto.randomUUID();
  req.requestId = requestId;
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
    console.log(JSON.stringify(entry));
  });

  next();
}

module.exports = { requestLogger };
