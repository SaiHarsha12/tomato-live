const { AppError } = require('../../lib/errors');

const ORDER_STATUSES = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'];

/**
 * Single source of truth for legal order transitions, allowed roles,
 * and extra domain guards.
 *
 * Key format: "<FROM>-><TO>"
 */
const TRANSITION_TABLE = Object.freeze({
  'PLACED->ACCEPTED': {
    roles: ['restaurant'],
    requiresPaid: true,
  },
  'ACCEPTED->READY': {
    roles: ['restaurant'],
  },
  'READY->PICKED_UP': {
    roles: ['rider'],
    requiresAssignedRider: true,
  },
  'PICKED_UP->DELIVERED': {
    roles: ['rider'],
    requiresAssignedRider: true,
  },
  'PLACED->CANCELLED': {
    roles: ['customer', 'restaurant', 'admin'],
  },
  'ACCEPTED->CANCELLED': {
    roles: ['restaurant', 'admin'],
  },
  'READY->CANCELLED': {
    roles: ['admin'],
  },
});

function getTransitionRule(fromStatus, toStatus) {
  return TRANSITION_TABLE[`${fromStatus}->${toStatus}`] || null;
}

/**
 * Validate whether `user` is allowed to move `order` from its current status to `toStatus`.
 * Throws AppError with the appropriate HTTP status on failure.
 */
function assertCanTransition(user, order, toStatus) {
  const rule = getTransitionRule(order.status, toStatus);
  if (!rule) {
    throw new AppError(
      409,
      'ILLEGAL_TRANSITION',
      `Cannot transition order from ${order.status} to ${toStatus}`,
    );
  }

  if (!rule.roles.includes(user.role)) {
    throw new AppError(
      403,
      'FORBIDDEN',
      `Role ${user.role} cannot transition order from ${order.status} to ${toStatus}`,
    );
  }

  if (user.role === 'customer' && order.customer_id !== user.id) {
    throw new AppError(403, 'FORBIDDEN', 'You can only update your own orders');
  }

  if (user.role === 'restaurant' && order.restaurant_owner_id !== user.id) {
    throw new AppError(403, 'FORBIDDEN', 'You can only update orders for your restaurant');
  }

  if (user.role === 'rider' && rule.requiresAssignedRider && order.rider_user_id !== user.id) {
    throw new AppError(403, 'FORBIDDEN', 'Only the assigned rider can perform this transition');
  }

  if (rule.requiresPaid && order.payment_status !== 'paid') {
    throw new AppError(
      409,
      'PAYMENT_REQUIRED',
      'Order must be paid before the restaurant can accept it',
    );
  }

  return rule;
}

module.exports = { ORDER_STATUSES, TRANSITION_TABLE, getTransitionRule, assertCanTransition };
