const { RIDERS_GEO_KEY } = require('../riders/location');
const { calculateEta, DEFAULT_ROAD_FACTOR, DEFAULT_SPEED_KMH } = require('../tracking/eta');

const TOOL_DEFINITIONS = Object.freeze([
  {
    type: 'function',
    function: {
      name: 'get_order',
      description: 'Fetch basic order details for the authenticated user.',
      parameters: {
        type: 'object',
        properties: { order_id: { type: 'string' } },
        required: ['order_id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_order_events',
      description: 'Fetch chronological order status and dispatch events for the authenticated user.',
      parameters: {
        type: 'object',
        properties: { order_id: { type: 'string' } },
        required: ['order_id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_delivery_eta',
      description: 'Compute current delivery ETA for the authenticated user order.',
      parameters: {
        type: 'object',
        properties: { order_id: { type: 'string' } },
        required: ['order_id'],
      },
    },
  },
]);

/**
 * Create tool handlers bound strictly to the authenticated server-injected `user`.
 * Even if a prompt injection passes a different user_id or order_id, tools never
 * return another customer's order.
 */
function createScopedTools({
  pool,
  redis,
  user,
  roadFactor = DEFAULT_ROAD_FACTOR,
  speedKmh = DEFAULT_SPEED_KMH,
  now = () => Date.now(),
}) {
  async function loadOwnedOrder(orderId) {
    if (!orderId || typeof orderId !== 'string') {
      return null;
    }
    const res = await pool.query(
      `SELECT o.id, o.customer_id, o.restaurant_id, o.rider_id, o.status, o.payment_status,
              o.total, o.delivery_lat, o.delivery_lng, o.created_at, o.updated_at,
              r.lat AS rest_lat, r.lng AS rest_lng
       FROM orders o
       JOIN restaurants r ON r.id = o.restaurant_id
       WHERE o.id = $1`,
      [orderId],
    );
    const order = res.rows[0];
    if (!order) return null;
    if (user.role !== 'admin' && order.customer_id !== user.id) {
      return null;
    }
    return order;
  }

  async function get_order({ order_id }) {
    const order = await loadOwnedOrder(order_id);
    if (!order) {
      return { error: 'ORDER_NOT_FOUND_OR_FORBIDDEN' };
    }
    return {
      id: order.id,
      status: order.status,
      payment_status: order.payment_status,
      total: order.total,
      rider_id: order.rider_id,
      created_at: order.created_at,
      updated_at: order.updated_at,
    };
  }

  async function get_order_events({ order_id }) {
    const order = await loadOwnedOrder(order_id);
    if (!order) {
      return { error: 'ORDER_NOT_FOUND_OR_FORBIDDEN' };
    }
    const res = await pool.query(
      `SELECT event_type, from_status, to_status, created_at
       FROM order_events
       WHERE order_id = $1
       ORDER BY created_at ASC`,
      [order.id],
    );
    return { events: res.rows };
  }

  async function get_delivery_eta({ order_id }) {
    const order = await loadOwnedOrder(order_id);
    if (!order) {
      return { error: 'ORDER_NOT_FOUND_OR_FORBIDDEN' };
    }

    let riderLocation = null;
    if (order.rider_id && redis && typeof redis.geopos === 'function') {
      const posRes = await redis.geopos(RIDERS_GEO_KEY, order.rider_id);
      const coords = posRes && posRes[0];
      if (coords && coords[0] != null && coords[1] != null) {
        riderLocation = { lng: Number(coords[0]), lat: Number(coords[1]) };
      }
    }

    return calculateEta({
      status: order.status,
      riderLocation,
      restaurantLocation: { lat: order.rest_lat, lng: order.rest_lng },
      deliveryLocation: { lat: order.delivery_lat, lng: order.delivery_lng },
      roadFactor,
      speedKmh,
      nowMs: now(),
    });
  }

  const handlers = {
    get_order,
    get_order_events,
    get_delivery_eta,
  };

  async function executeTool(name, args = {}) {
    const fn = handlers[name];
    if (!fn) {
      return { error: 'UNKNOWN_TOOL' };
    }
    // Never accept user_id from model arguments.
    return fn({ order_id: args.order_id });
  }

  return { loadOwnedOrder, get_order, get_order_events, get_delivery_eta, executeTool };
}

function buildFallbackAnswer({ order, delayReason, eta }) {
  const etaPart =
    eta && eta.eta_minutes !== null
      ? ` Estimated delivery time: ${eta.eta_minutes} minutes (${eta.basis}).`
      : ' Delivery ETA is not available yet because no rider with a live location is assigned.';

  const reasonMessages = {
    PAYMENT_PENDING: 'Your order is waiting for payment confirmation before the restaurant can accept it.',
    KITCHEN_SLOW: 'The restaurant is taking longer than usual to prepare your order.',
    NO_RIDER_AVAILABLE: 'Your order is ready and we are waiting for an available nearby rider.',
    OFFERS_TIMING_OUT: 'Your order is ready, and previous rider offers timed out while we search for the next rider.',
    TRAVEL_SLOW: 'Your rider has picked up the order, but delivery travel is taking longer than expected.',
    ON_TIME: `Your order is currently ${order.status} and progressing normally.`,
  };

  return `Order ${order.id} is currently ${order.status} (payment: ${order.payment_status}). ${reasonMessages[delayReason] || reasonMessages.ON_TIME}${etaPart}`;
}

module.exports = { TOOL_DEFINITIONS, createScopedTools, buildFallbackAnswer };
