const crypto = require('node:crypto');
const express = require('express');
const { z } = require('zod');
const { AppError } = require('../../lib/errors');
const { requireAuth, requireRole, canAccessOrder } = require('../../lib/middleware');
const { trackingChannelForOrder } = require('../riders/location');
const { createTrackOrderHandler } = require('../tracking/sse');
const { createSharedSubscriberHub } = require('../tracking/pubsub');
const { ORDER_STATUSES, assertCanTransition } = require('./transitions');

const orderItemSchema = z.object({
  name: z.string().trim().min(1).max(200),
  qty: z.number().int().min(1).max(100),
  price: z.number().int().min(0),
});

const createOrderSchema = z.object({
  restaurant_id: z.string().uuid(),
  items: z.array(orderItemSchema).min(1).max(100),
  delivery: z.object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
  }),
});

const updateStatusSchema = z.object({
  status: z.enum(ORDER_STATUSES),
});

const uuidParamSchema = z.string().uuid();

function hashRequest(payload) {
  const canonical = JSON.stringify({
    restaurant_id: payload.restaurant_id,
    items: payload.items.map((item) => ({
      name: item.name,
      qty: item.qty,
      price: item.price,
    })),
    delivery: {
      lat: payload.delivery.lat,
      lng: payload.delivery.lng,
    },
  });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

function formatOrder(row) {
  return {
    id: row.id,
    customer_id: row.customer_id,
    restaurant_id: row.restaurant_id,
    rider_id: row.rider_id,
    status: row.status,
    payment_status: row.payment_status,
    total: row.total,
    items: row.items || [],
    delivery: {
      lat: row.delivery_lat,
      lng: row.delivery_lng,
    },
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function createOrdersRouter({
  pool,
  redis,
  createSubscriber,
  jwtSecret,
  dispatchQueue,
  trackingConfig = {},
  now = () => Date.now(),
}) {
  const router = express.Router();
  const auth = requireAuth(jwtSecret);
  const subscriberHub = createSharedSubscriberHub({
    createSubscriber:
      createSubscriber ||
      (redis && typeof redis.duplicate === 'function' ? () => redis.duplicate() : null),
  });
  router.subscriberHub = subscriberHub;

  // GET /api/orders/:id/track - SSE live tracking for owning customer or admin
  router.get(
    '/:id/track',
    auth,
    createTrackOrderHandler({
      pool,
      redis,
      subscriberHub,
      heartbeatMs: trackingConfig.heartbeatMs,
      roadFactor: trackingConfig.roadFactor,
      speedKmh: trackingConfig.speedKmh,
      now,
    }),
  );

  // POST /api/orders - customer only, Idempotency-Key required
  router.post('/', auth, requireRole('customer'), async (req, res, next) => {
    try {
      const idempotencyKey = (req.get('idempotency-key') || '').trim();
      if (!idempotencyKey) {
        return next(new AppError(400, 'MISSING_IDEMPOTENCY_KEY', 'Idempotency-Key header is required'));
      }

      const input = createOrderSchema.parse(req.body);
      const requestHash = hashRequest(input);
      // Total is always computed on the server in integer minor units.
      const total = input.items.reduce((sum, item) => sum + item.qty * item.price, 0);

      const tDb = performance.now();
      const client = await pool.connect();
      let responseStatus = 201;
      let responseBody;
      try {
        await client.query('BEGIN');

        // Insert idempotency key first inside the same transaction.
        // Under Postgres READ COMMITTED, concurrent inserts with the same (customer_id, key)
        // block until the winner commits or rolls back, then return rowCount === 0 here.
        const keyInsert = await client.query(
          `INSERT INTO idempotency_keys (customer_id, key, request_hash)
           VALUES ($1, $2, $3)
           ON CONFLICT (customer_id, key) DO NOTHING
           RETURNING id`,
          [req.user.id, idempotencyKey, requestHash],
        );

        if (keyInsert.rowCount === 0) {
          const existing = await client.query(
            `SELECT request_hash, response_status, response_body
             FROM idempotency_keys
             WHERE customer_id = $1 AND key = $2`,
            [req.user.id, idempotencyKey],
          );
          const row = existing.rows[0];
          await client.query('ROLLBACK');

          if (!row) {
            return next(new AppError(409, 'CONFLICT', 'Idempotency key conflict; please retry'));
          }
          if (row.request_hash !== requestHash) {
            return next(
              new AppError(
                422,
                'IDEMPOTENCY_KEY_REUSED',
                'Idempotency-Key was already used with a different request body',
              ),
            );
          }

          return res.status(row.response_status || 200).json(row.response_body);
        }

        const restaurantRes = await client.query(
          'SELECT id FROM restaurants WHERE id = $1',
          [input.restaurant_id],
        );
        if (restaurantRes.rowCount === 0) {
          await client.query('ROLLBACK');
          return next(new AppError(404, 'RESTAURANT_NOT_FOUND', 'Restaurant not found'));
        }

        const orderRes = await client.query(
          `INSERT INTO orders (
             customer_id, restaurant_id, status, payment_status, total,
             items, delivery_address, delivery_lat, delivery_lng
           )
           VALUES ($1, $2, 'PLACED', 'pending', $3, $4::jsonb, '', $5, $6)
           RETURNING id, customer_id, restaurant_id, rider_id, status, payment_status,
                     total, items, delivery_lat, delivery_lng, created_at, updated_at`,
          [
            req.user.id,
            input.restaurant_id,
            total,
            JSON.stringify(input.items),
            input.delivery.lat,
            input.delivery.lng,
          ],
        );

        const order = orderRes.rows[0];

        await client.query(
          `INSERT INTO order_events (order_id, event_type, from_status, to_status, actor_id, payload)
           VALUES ($1, 'ORDER_PLACED', NULL, 'PLACED', $2, $3::jsonb)`,
          [order.id, req.user.id, JSON.stringify({ total })],
        );

        responseBody = formatOrder(order);

        await client.query(
          `UPDATE idempotency_keys
           SET response_status = $1, response_body = $2::jsonb
           WHERE id = $3`,
          [responseStatus, JSON.stringify(responseBody), keyInsert.rows[0].id],
        );

        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
        req.addTiming?.('dbMs', performance.now() - tDb);
      }

      return res.status(responseStatus).json(responseBody);
    } catch (err) {
      return next(err);
    }
  });

  // GET /api/orders/:id - owner (customer/restaurant/assigned rider) or admin
  router.get('/:id', auth, async (req, res, next) => {
    try {
      const orderId = uuidParamSchema.parse(req.params.id);
      const result = await pool.query(
        `SELECT o.id, o.customer_id, o.restaurant_id, o.rider_id, o.status, o.payment_status,
                o.total, o.items, o.delivery_lat, o.delivery_lng, o.created_at, o.updated_at,
                r.owner_id AS restaurant_owner_id,
                d.user_id AS rider_user_id
         FROM orders o
         JOIN restaurants r ON r.id = o.restaurant_id
         LEFT JOIN riders d ON d.id = o.rider_id
         WHERE o.id = $1`,
        [orderId],
      );

      const order = result.rows[0];
      if (!order) {
        return next(new AppError(404, 'ORDER_NOT_FOUND', 'Order not found'));
      }

      if (!canAccessOrder(req.user, order)) {
        return next(new AppError(403, 'FORBIDDEN', 'You do not have access to this order'));
      }

      return res.status(200).json(formatOrder(order));
    } catch (err) {
      return next(err);
    }
  });

  // POST /api/orders/:id/status - state machine transition guarded by conditional UPDATE
  router.post('/:id/status', auth, async (req, res, next) => {
    try {
      const orderId = uuidParamSchema.parse(req.params.id);
      const { status: toStatus } = updateStatusSchema.parse(req.body);

      const client = await pool.connect();
      let updated;
      let fromStatus;
      try {
        await client.query('BEGIN');

        const currentRes = await client.query(
          `SELECT o.id, o.customer_id, o.restaurant_id, o.rider_id, o.status, o.payment_status,
                  o.total, o.items, o.delivery_lat, o.delivery_lng, o.created_at, o.updated_at,
                  r.owner_id AS restaurant_owner_id,
                  d.user_id AS rider_user_id
           FROM orders o
           JOIN restaurants r ON r.id = o.restaurant_id
           LEFT JOIN riders d ON d.id = o.rider_id
           WHERE o.id = $1
           FOR UPDATE OF o`,
          [orderId],
        );

        const order = currentRes.rows[0];
        if (!order) {
          await client.query('ROLLBACK');
          return next(new AppError(404, 'ORDER_NOT_FOUND', 'Order not found'));
        }

        const rule = assertCanTransition(req.user, order, toStatus);
        fromStatus = order.status;

        // Conditional UPDATE guarantees two racing requests cannot both transition the same order.
        const paidClause = rule.requiresPaid ? " AND payment_status = 'paid'" : '';
        const updateRes = await client.query(
          `UPDATE orders
           SET status = $1, updated_at = NOW()
           WHERE id = $2 AND status = $3${paidClause}
           RETURNING id, customer_id, restaurant_id, rider_id, status, payment_status,
                     total, items, delivery_lat, delivery_lng, created_at, updated_at`,
          [toStatus, orderId, fromStatus],
        );

        if (updateRes.rowCount === 0) {
          await client.query('ROLLBACK');
          return next(
            new AppError(409, 'CONFLICT', 'Order status changed concurrently; please retry'),
          );
        }

        updated = updateRes.rows[0];

        await client.query(
          `INSERT INTO order_events (order_id, event_type, from_status, to_status, actor_id, payload)
           VALUES ($1, 'STATUS_CHANGED', $2, $3, $4, '{}'::jsonb)`,
          [updated.id, fromStatus, toStatus, req.user.id],
        );

        // Because only one request can pass the conditional UPDATE above,
        // rider load is released exactly once on DELIVERED or CANCELLED.
        if (toStatus === 'DELIVERED' || toStatus === 'CANCELLED') {
          const ridersToRelease = new Set();
          if (updated.rider_id) {
            ridersToRelease.add(updated.rider_id);
          }

          // Closing pending offers also catches slots reserved by dispatch before acceptance.
          const expiredRes = await client.query(
            `UPDATE offers
             SET status = 'expired', responded_at = NOW()
             WHERE order_id = $1 AND status = 'pending'
             RETURNING rider_id`,
            [updated.id],
          );
          for (const row of expiredRes.rows || []) {
            if (row.rider_id) ridersToRelease.add(row.rider_id);
          }

          for (const riderId of ridersToRelease) {
            await client.query(
              `UPDATE riders
               SET load = GREATEST(load - 1, 0), updated_at = NOW()
               WHERE id = $1`,
              [riderId],
            );
          }
        }

        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }

      // Publish status change to tracking SSE subscribers after commit.
      if (redis && typeof redis.publish === 'function') {
        await redis
          .publish(
            trackingChannelForOrder(updated.id),
            JSON.stringify({
              type: 'status_change',
              order_id: updated.id,
              from_status: fromStatus,
              status: updated.status,
              rider_id: updated.rider_id,
              ts: now(),
            }),
          )
          .catch(() => {});
      }

      // Enqueue dispatch job ONLY after commit so the worker always sees READY in Postgres.
      if (toStatus === 'READY' && dispatchQueue) {
        await dispatchQueue.add(
          'dispatch-order',
          { orderId: updated.id },
          { jobId: `dispatch-${updated.id}` },
        );
      }

      return res.status(200).json(formatOrder(updated));
    } catch (err) {
      return next(err);
    }
  });

  return router;
}

module.exports = { createOrdersRouter, createOrderSchema, updateStatusSchema, hashRequest };
