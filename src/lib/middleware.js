const { AppError } = require('./errors');
const { verifyToken } = require('./auth');

/**
 * Verify the Bearer JWT and attach `req.user = { id, role }`.
 */
function requireAuth(jwtSecret) {
  return (req, _res, next) => {
    const t0 = performance.now();
    const done = (err) => {
      req.addTiming?.('authMs', performance.now() - t0);
      return next(err);
    };

    const header = req.get('authorization');
    if (!header || !header.startsWith('Bearer ')) {
      return done(new AppError(401, 'UNAUTHORIZED', 'Missing or invalid Authorization header'));
    }

    const token = header.slice('Bearer '.length).trim();
    if (!token) {
      return done(new AppError(401, 'UNAUTHORIZED', 'Missing bearer token'));
    }

    try {
      const payload = verifyToken(token, jwtSecret);
      if (!payload.sub || !payload.role) {
        return done(new AppError(401, 'UNAUTHORIZED', 'Invalid token payload'));
      }
      req.user = { id: payload.sub, role: payload.role };
      return done();
    } catch (_err) {
      return done(new AppError(401, 'UNAUTHORIZED', 'Invalid or expired token'));
    }
  };
}

/**
 * Restrict a route to specific roles. Must run after `requireAuth`.
 */
function requireRole(...allowedRoles) {
  return (req, _res, next) => {
    if (!req.user) {
      return next(new AppError(401, 'UNAUTHORIZED', 'Authentication required'));
    }
    if (!allowedRoles.includes(req.user.role)) {
      return next(new AppError(403, 'FORBIDDEN', 'You do not have permission to perform this action'));
    }
    return next();
  };
}

/**
 * Check whether the authenticated user owns a resource (admins always pass).
 * Throws 403 if the user is not the owner and not an admin.
 */
function assertOwnerOrAdmin(user, ownerId, resourceLabel = 'resource') {
  if (!user) {
    throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
  }
  if (user.role === 'admin') {
    return;
  }
  if (user.id !== ownerId) {
    throw new AppError(403, 'FORBIDDEN', `You do not have access to this ${resourceLabel}`);
  }
}

/**
 * Ownership check for orders: customers see their own orders, restaurants see orders
 * for their restaurant, riders see orders assigned to them, and admins see all.
 */
function canAccessOrder(user, order) {
  if (!user) return false;
  if (user.role === 'admin') return true;
  if (user.role === 'customer') return order.customer_id === user.id;
  if (user.role === 'restaurant') return order.restaurant_owner_id === user.id;
  if (user.role === 'rider') return order.rider_user_id === user.id;
  return false;
}

/**
 * Ownership check for dispatch offers: riders see only their own offers, admins see all.
 */
function canAccessOffer(user, offer) {
  if (!user) return false;
  if (user.role === 'admin') return true;
  if (user.role === 'rider') return offer.rider_user_id === user.id;
  return false;
}

module.exports = {
  requireAuth,
  requireRole,
  assertOwnerOrAdmin,
  canAccessOrder,
  canAccessOffer,
};
