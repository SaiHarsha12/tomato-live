const { ZodError } = require('zod');

/**
 * Operational error that carries an HTTP status and stable error code
 * matching the single response format: { error: { code, message, details } }.
 */
class AppError extends Error {
  constructor(status, code, message, details = []) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function sendError(res, status, code, message, details = []) {
  return res.status(status).json({
    error: { code, message, details },
  });
}

function notFoundHandler(req, res) {
  return sendError(res, 404, 'NOT_FOUND', `Route ${req.method} ${req.originalUrl} not found`);
}

// Express identifies error middleware strictly by its 4-argument signature.
// eslint-disable-next-line no-unused-vars
function errorHandler(err, req, res, _next) {
  if (err instanceof AppError) {
    return sendError(res, err.status, err.code, err.message, err.details);
  }

  if (err instanceof ZodError) {
    const details = err.issues.map((issue) => ({
      path: issue.path.join('.'),
      message: issue.message,
    }));
    return sendError(res, 400, 'VALIDATION_ERROR', 'Request validation failed', details);
  }

  if (err && err.type === 'entity.parse.failed') {
    return sendError(res, 400, 'INVALID_JSON', 'Request body contains invalid JSON');
  }

  // Never leak internal stack traces or database error strings to clients.
  console.error(
    JSON.stringify({
      level: 'error',
      requestId: req.requestId,
      message: err?.message || 'Unhandled error',
      stack: process.env.NODE_ENV === 'production' ? undefined : err?.stack,
    }),
  );

  return sendError(res, 500, 'INTERNAL_ERROR', 'An unexpected error occurred');
}

module.exports = { AppError, sendError, notFoundHandler, errorHandler };
