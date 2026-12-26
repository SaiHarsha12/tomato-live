const express = require('express');
const { z } = require('zod');
const { AppError } = require('../../lib/errors');
const { requireAuth, requireRole } = require('../../lib/middleware');
const { recordRiderLocation } = require('./location');

const uuidParamSchema = z.string().uuid();

const locationBodySchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});

function createRidersRouter({ pool, redis, jwtSecret, now = () => Date.now() }) {
  const router = express.Router();
  const auth = requireAuth(jwtSecret);

  async function assertRiderOwner(req, riderId) {
    const t0 = performance.now();
    const riderRes = await pool.query(
      'SELECT id, user_id FROM riders WHERE id = $1',
      [riderId],
    );
    req.addTiming?.('dbMs', performance.now() - t0);
    const rider = riderRes.rows[0];
    if (!rider) {
      throw new AppError(404, 'RIDER_NOT_FOUND', 'Rider not found');
    }
    if (rider.user_id !== req.user.id) {
      throw new AppError(403, 'FORBIDDEN', 'You do not have access to this rider');
    }
    return rider;
  }

  // POST /api/riders/:id/location - only that rider may post; zero Postgres writes per ping
  router.post('/:id/location', auth, requireRole('rider'), async (req, res, next) => {
    try {
      const riderId = uuidParamSchema.parse(req.params.id);
      const { lat, lng } = locationBodySchema.parse(req.body);

      await assertRiderOwner(req, riderId);

      // Read-only lookup of active orders assigned to this rider (no Postgres write per ping).
      const tOrders = performance.now();
      const activeOrdersRes = await pool.query(
        `SELECT id
         FROM orders
         WHERE rider_id = $1
           AND status NOT IN ('DELIVERED', 'CANCELLED')`,
        [riderId],
      );
      req.addTiming?.('dbMs', performance.now() - tOrders);
      const activeOrderIds = activeOrdersRes.rows.map((row) => row.id);

      const tRedis = performance.now();
      const result = await recordRiderLocation({
        redis,
        riderId,
        lat,
        lng,
        activeOrderIds,
        now,
      });
      req.addTiming?.('redisMs', performance.now() - tRedis);

      return res.status(200).json({
        rider_id: riderId,
        lat,
        lng,
        ts: result.ts,
        published_orders: result.publishedOrders,
      });
    } catch (err) {
      return next(err);
    }
  });

  // GET /api/riders/:id/offers - returns pending, unexpired offers only
  router.get('/:id/offers', auth, requireRole('rider'), async (req, res, next) => {
    try {
      const riderId = uuidParamSchema.parse(req.params.id);
      await assertRiderOwner(req, riderId);

      const tOffers = performance.now();
      const offersRes = await pool.query(
        `SELECT id AS offer_id, order_id
         FROM offers
         WHERE rider_id = $1
           AND status = 'pending'
           AND expires_at > NOW()
         ORDER BY created_at ASC`,
        [riderId],
      );
      req.addTiming?.('dbMs', performance.now() - tOffers);

      return res.status(200).json({ offers: offersRes.rows });
    } catch (err) {
      return next(err);
    }
  });

  // POST /api/riders/:id/offers/:offerId/accept
  // Global lock order: orders -> offers (load was already reserved at dispatch time).
  router.post(
    '/:id/offers/:offerId/accept',
    auth,
    requireRole('rider'),
    async (req, res, next) => {
      try {
        const riderId = uuidParamSchema.parse(req.params.id);
        const offerId = uuidParamSchema.parse(req.params.offerId);
        await assertRiderOwner(req, riderId);

        const client = await pool.connect();
        let accepted;
        try {
          await client.query('BEGIN');

          // Look up order_id for this offer first so we can lock the orders row FIRST.
          const offerLookup = await client.query(
            'SELECT id, order_id, rider_id FROM offers WHERE id = $1',
            [offerId],
          );
          const lookup = offerLookup.rows[0];
          if (!lookup) {
            await client.query('ROLLBACK');
            return next(new AppError(409, 'OFFER_UNAVAILABLE', 'Offer is no longer available'));
          }

          // 1. Lock the orders row first (global lock order).
          const orderLock = await client.query(
            `SELECT id, status, rider_id
             FROM orders
             WHERE id = $1
             FOR UPDATE`,
            [lookup.order_id],
          );
          const order = orderLock.rows[0];
          if (!order || order.status !== 'READY' || order.rider_id !== null) {
            await client.query('ROLLBACK');
            return next(
              new AppError(409, 'ORDER_UNAVAILABLE', 'Order is no longer available for assignment'),
            );
          }

          // 2. Mark offer accepted only if it belongs to this rider, is pending, and unexpired.
          // Database clock (NOW()) guarantees a late accept gets 409 even if expiry job hasn't run.
          const acceptOffer = await client.query(
            `UPDATE offers
             SET status = 'accepted', responded_at = NOW()
             WHERE id = $1
               AND rider_id = $2
               AND status = 'pending'
               AND expires_at > NOW()
             RETURNING id, order_id, rider_id`,
            [offerId, riderId],
          );
          if (acceptOffer.rowCount === 0) {
            await client.query('ROLLBACK');
            return next(
              new AppError(409, 'OFFER_UNAVAILABLE', 'Offer is expired, already handled, or not yours'),
            );
          }

          // 3. Assign orders.rider_id only if NULL and READY. Do NOT increment riders.load again.
          const assignOrder = await client.query(
            `UPDATE orders
             SET rider_id = $1, updated_at = NOW()
             WHERE id = $2
               AND rider_id IS NULL
               AND status = 'READY'
             RETURNING id, status, rider_id`,
            [riderId, lookup.order_id],
          );
          if (assignOrder.rowCount === 0) {
            await client.query('ROLLBACK');
            return next(
              new AppError(409, 'ORDER_UNAVAILABLE', 'Order is no longer available for assignment'),
            );
          }

          await client.query(
            `INSERT INTO order_events (order_id, event_type, from_status, to_status, actor_id, payload)
             VALUES ($1, 'OFFER_ACCEPTED', 'READY', 'READY', $2, $3::jsonb)`,
            [lookup.order_id, req.user.id, JSON.stringify({ offer_id: offerId, rider_id: riderId })],
          );

          await client.query('COMMIT');
          accepted = {
            offer_id: offerId,
            order_id: lookup.order_id,
            rider_id: riderId,
            status: 'accepted',
          };
        } catch (err) {
          await client.query('ROLLBACK');
          throw err;
        } finally {
          client.release();
        }

        return res.status(200).json(accepted);
      } catch (err) {
        return next(err);
      }
    },
  );

  return router;
}

module.exports = { createRidersRouter, locationBodySchema };
