const crypto = require('node:crypto');
const express = require('express');
const { z } = require('zod');
const { AppError } = require('../../lib/errors');
const { hashPassword, signToken } = require('../../lib/auth');

const RIDERS_GEO_KEY = 'riders:geo';
const MAX_RADIUS_KM = 2;

const evalActorsSchema = z.object({
  riders: z.number().int().min(0).max(500).default(0),
  restaurants: z.number().int().min(0).max(200).default(0),
  customers: z.number().int().min(0).max(500).default(0),
  near: z.object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
  }),
  rider_capacity: z.number().int().min(1).max(20).default(2),
});

/**
 * Pick a random coordinate uniformly distributed inside a circle of `radiusKm`
 * around `(lat, lng)`.
 */
function randomPointNear(lat, lng, radiusKm = MAX_RADIUS_KM) {
  const radiusInDegrees = radiusKm / 111.32;
  const u = Math.random();
  const v = Math.random();
  const w = radiusInDegrees * Math.sqrt(u);
  const t = 2 * Math.PI * v;
  const latOffset = w * Math.sin(t);
  const cosLat = Math.max(Math.cos((lat * Math.PI) / 180), 0.01);
  const lngOffset = (w * Math.cos(t)) / cosLat;

  return {
    lat: Math.max(-90, Math.min(90, lat + latOffset)),
    lng: Math.max(-180, Math.min(180, lng + lngOffset)),
  };
}

function createEvalRouter({ pool, redis, jwtSecret, jwtExpiresIn = '1d', enableEval = false }) {
  const router = express.Router();

  router.post('/actors', async (req, res, next) => {
    if (!enableEval) {
      return next(new AppError(404, 'NOT_FOUND', `Route ${req.method} ${req.originalUrl} not found`));
    }

    try {
      const input = evalActorsSchema.parse(req.body);
      const batchId = crypto.randomBytes(6).toString('hex');
      // Hash once per eval batch so creating 100+ actors stays fast (~50ms instead of seconds).
      const passwordHash = await hashPassword(crypto.randomBytes(24).toString('hex'));

      const riders = [];
      const restaurants = [];
      const customers = [];
      const geoArgs = [];

      const client = await pool.connect();
      try {
        await client.query('BEGIN');

        if (input.riders > 0) {
          const emails = [];
          const names = [];
          const capacities = [];
          const lats = [];
          const lngs = [];

          for (let i = 0; i < input.riders; i += 1) {
            const point = randomPointNear(input.near.lat, input.near.lng);
            emails.push(`eval-rider-${batchId}-${i}@eval.local`);
            names.push(`Eval Rider ${i + 1}`);
            capacities.push(input.rider_capacity);
            lats.push(point.lat);
            lngs.push(point.lng);
          }

          // One batched insert for all rider users, then one batched insert for all riders.
          const userRes = await client.query(
            `INSERT INTO users (email, password_hash, name, role)
             SELECT e, $2, n, 'rider'
             FROM UNNEST($1::text[], $3::text[]) AS t(e, n)
             RETURNING id, role`,
            [emails, passwordHash, names],
          );

          const userIds = userRes.rows.map((row) => row.id);
          const riderRes = await client.query(
            `INSERT INTO riders (user_id, capacity, load, is_available, lat, lng)
             SELECT uid, cap, 0, TRUE, lat, lng
             FROM UNNEST($1::uuid[], $2::int[], $3::float8[], $4::float8[]) AS t(uid, cap, lat, lng)
             RETURNING id, user_id, capacity, lat, lng`,
            [userIds, capacities, lats, lngs],
          );

          for (const row of riderRes.rows) {
            const token = signToken({ id: row.user_id, role: 'rider' }, jwtSecret, jwtExpiresIn);
            riders.push({ id: row.id, token, capacity: row.capacity });
            // Redis GEOADD takes longitude first, then latitude.
            geoArgs.push(row.lng, row.lat, row.id);
          }
        }

        if (input.restaurants > 0) {
          const emails = [];
          const names = [];
          const lats = [];
          const lngs = [];

          for (let i = 0; i < input.restaurants; i += 1) {
            const point = randomPointNear(input.near.lat, input.near.lng);
            emails.push(`eval-restaurant-${batchId}-${i}@eval.local`);
            names.push(`Eval Restaurant ${i + 1}`);
            lats.push(point.lat);
            lngs.push(point.lng);
          }

          const userRes = await client.query(
            `INSERT INTO users (email, password_hash, name, role)
             SELECT e, $2, n, 'restaurant'
             FROM UNNEST($1::text[], $3::text[]) AS t(e, n)
             RETURNING id, role`,
            [emails, passwordHash, names],
          );

          const ownerIds = userRes.rows.map((row) => row.id);
          const restRes = await client.query(
            `INSERT INTO restaurants (owner_id, name, lat, lng, is_open)
             SELECT oid, n, lat, lng, TRUE
             FROM UNNEST($1::uuid[], $2::text[], $3::float8[], $4::float8[]) AS t(oid, n, lat, lng)
             RETURNING id, owner_id`,
            [ownerIds, names, lats, lngs],
          );

          for (const row of restRes.rows) {
            const token = signToken({ id: row.owner_id, role: 'restaurant' }, jwtSecret, jwtExpiresIn);
            restaurants.push({ id: row.id, token });
          }
        }

        if (input.customers > 0) {
          const emails = [];
          const names = [];

          for (let i = 0; i < input.customers; i += 1) {
            emails.push(`eval-customer-${batchId}-${i}@eval.local`);
            names.push(`Eval Customer ${i + 1}`);
          }

          const userRes = await client.query(
            `INSERT INTO users (email, password_hash, name, role)
             SELECT e, $2, n, 'customer'
             FROM UNNEST($1::text[], $3::text[]) AS t(e, n)
             RETURNING id, role`,
            [emails, passwordHash, names],
          );

          for (const row of userRes.rows) {
            const token = signToken({ id: row.id, role: 'customer' }, jwtSecret, jwtExpiresIn);
            customers.push({ id: row.id, token });
          }
        }

        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }

      // Single batched GEOADD call marks all newly created riders as online in Redis.
      if (geoArgs.length > 0 && redis) {
        await redis.geoadd(RIDERS_GEO_KEY, ...geoArgs);
      }

      return res.status(201).json({ riders, restaurants, customers });
    } catch (err) {
      return next(err);
    }
  });

  return router;
}

module.exports = { createEvalRouter, evalActorsSchema, randomPointNear, RIDERS_GEO_KEY };
