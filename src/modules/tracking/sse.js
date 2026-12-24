const { z } = require('zod');
const { AppError } = require('../../lib/errors');
const { trackingChannelForOrder, RIDERS_GEO_KEY } = require('../riders/location');
const { calculateEta, DEFAULT_ROAD_FACTOR, DEFAULT_SPEED_KMH } = require('./eta');

const uuidParamSchema = z.string().uuid();

function writeSseEvent(res, event, data) {
  res.write(`event: ${event}\n`);
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

/**
 * Create the GET /api/orders/:id/track SSE handler.
 * Access: owning customer or admin only.
 */
function createTrackOrderHandler({
  pool,
  redis,
  createSubscriber,
  heartbeatMs = 25_000,
  roadFactor = DEFAULT_ROAD_FACTOR,
  speedKmh = DEFAULT_SPEED_KMH,
  now = () => Date.now(),
}) {
  return async (req, res, next) => {
    try {
      const orderId = uuidParamSchema.parse(req.params.id);

      const orderRes = await pool.query(
        `SELECT o.id, o.customer_id, o.rider_id, o.status, o.payment_status,
                o.delivery_lat, o.delivery_lng,
                r.lat AS rest_lat, r.lng AS rest_lng
         FROM orders o
         JOIN restaurants r ON r.id = o.restaurant_id
         WHERE o.id = $1`,
        [orderId],
      );
      const order = orderRes.rows[0];
      if (!order) {
        return next(new AppError(404, 'ORDER_NOT_FOUND', 'Order not found'));
      }

      if (req.user.role !== 'admin' && order.customer_id !== req.user.id) {
        return next(new AppError(403, 'FORBIDDEN', 'Only the owning customer or admin may track this order'));
      }

      // Fetch current rider location from Redis GEO if assigned.
      let riderLocation = null;
      if (order.rider_id && redis && typeof redis.geopos === 'function') {
        const posRes = await redis.geopos(RIDERS_GEO_KEY, order.rider_id);
        const coords = posRes && posRes[0];
        if (coords && coords[0] != null && coords[1] != null) {
          riderLocation = { lng: Number(coords[0]), lat: Number(coords[1]) };
        }
      }

      const restaurantLocation = { lat: order.rest_lat, lng: order.rest_lng };
      const deliveryLocation = { lat: order.delivery_lat, lng: order.delivery_lng };
      let currentStatus = order.status;

      const buildEta = () =>
        calculateEta({
          status: currentStatus,
          riderLocation,
          restaurantLocation,
          deliveryLocation,
          roadFactor,
          speedKmh,
          nowMs: now(),
        });

      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      // Prevent reverse proxies from buffering SSE frames.
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders();

      // Send initial snapshot immediately on connect.
      writeSseEvent(res, 'snapshot', {
        order_id: order.id,
        status: currentStatus,
        payment_status: order.payment_status,
        rider_id: order.rider_id,
        restaurant: restaurantLocation,
        delivery: deliveryLocation,
        rider_location: riderLocation,
        eta: buildEta(),
      });

      const channel = trackingChannelForOrder(orderId);
      const subscriber = createSubscriber
        ? createSubscriber()
        : redis && typeof redis.duplicate === 'function'
          ? redis.duplicate()
          : null;

      let closed = false;
      const heartbeatTimer = setInterval(() => {
        if (!closed) {
          res.write(': heartbeat\n\n');
        }
      }, heartbeatMs);
      heartbeatTimer.unref();

      const cleanup = () => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeatTimer);
        if (subscriber) {
          subscriber.unsubscribe(channel).catch(() => {});
          if (typeof subscriber.quit === 'function') {
            subscriber.quit().catch(() => {});
          }
        }
      };

      req.on('close', cleanup);

      if (subscriber) {
        subscriber.on('message', (msgChannel, rawMessage) => {
          if (closed || msgChannel !== channel) return;

          let msg;
          try {
            msg = JSON.parse(rawMessage);
          } catch (_err) {
            return;
          }

          if (msg.type === 'rider_location') {
            riderLocation = { lat: msg.lat, lng: msg.lng };
            writeSseEvent(res, 'rider_location', {
              order_id: order.id,
              rider_id: msg.rider_id,
              lat: msg.lat,
              lng: msg.lng,
              ts: msg.ts,
            });
            writeSseEvent(res, 'eta', {
              order_id: order.id,
              ...buildEta(),
            });
          } else if (msg.type === 'status_change') {
            currentStatus = msg.status;
            if (msg.rider_id !== undefined) {
              order.rider_id = msg.rider_id;
            }
            writeSseEvent(res, 'status', {
              order_id: order.id,
              status: msg.status,
              from_status: msg.from_status,
              rider_id: order.rider_id,
              ts: msg.ts,
            });
            writeSseEvent(res, 'eta', {
              order_id: order.id,
              ...buildEta(),
            });
          }
        });

        await subscriber.subscribe(channel);
      }
    } catch (err) {
      return next(err);
    }
  };
}

module.exports = { createTrackOrderHandler, writeSseEvent };
