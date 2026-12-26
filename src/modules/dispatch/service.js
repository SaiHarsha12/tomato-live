const { findOnlineRidersPage } = require('../riders/location');

const DEFAULT_DISPATCH_RADIUS_KM = 5;
const DEFAULT_OFFER_TTL_SECONDS = 30;
const DEFAULT_RETRY_DELAY_MS = 5_000;
// Start small to minimize Redis payload on the common case, then widen only if
// all nearer riders are full, offline, or already offered this order.
const CANDIDATE_LIMIT_TIERS = Object.freeze([20, 100, 500]);

/**
 * Attempt to dispatch a single READY order with no rider.
 *
 * Global lock order: orders -> riders -> offers.
 * Always runs inside the BullMQ worker (never inside an HTTP request).
 */
async function dispatchOrder({
  pool,
  redis,
  dispatchQueue,
  orderId,
  radiusKm = DEFAULT_DISPATCH_RADIUS_KM,
  offerTtlSeconds = DEFAULT_OFFER_TTL_SECONDS,
  retryDelayMs = DEFAULT_RETRY_DELAY_MS,
  now = () => Date.now(),
}) {
  // Fetch order + restaurant coordinates and already-offered riders before locking,
  // so we do not hold a Postgres row lock while querying Redis GEO.
  const preRes = await pool.query(
    `SELECT o.id, o.status, o.rider_id, r.lat AS rest_lat, r.lng AS rest_lng
     FROM orders o
     JOIN restaurants r ON r.id = o.restaurant_id
     WHERE o.id = $1`,
    [orderId],
  );

  const pre = preRes.rows[0];
  if (!pre || pre.status !== 'READY' || pre.rider_id !== null) {
    return { status: 'skipped', reason: 'order_not_dispatchable' };
  }

  let createdOffer = null;
  let shouldRetry = false;
  let lastCheckedRiderIds = new Set();

  for (const limit of CANDIDATE_LIMIT_TIERS) {
    // Query Redis outside the Postgres row lock so we never hold locks during network I/O.
    const { riders: candidates, rawCount } = await findOnlineRidersPage({
      redis,
      lat: pre.rest_lat,
      lng: pre.rest_lng,
      radiusKm,
      maxCandidates: limit,
      now,
    });

    const newCandidates = candidates.filter((c) => !lastCheckedRiderIds.has(c.riderId));
    for (const c of candidates) lastCheckedRiderIds.add(c.riderId);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // 1. Lock the orders row first (global lock order).
      const orderRes = await client.query(
        `SELECT id, status, rider_id
         FROM orders
         WHERE id = $1
         FOR UPDATE`,
        [orderId],
      );
      const order = orderRes.rows[0];
      if (!order || order.status !== 'READY' || order.rider_id !== null) {
        await client.query('ROLLBACK');
        return { status: 'skipped', reason: 'order_not_dispatchable' };
      }

      // Check if there is already a live pending offer (partial unique index also guards this).
      const pendingRes = await client.query(
        `SELECT id, expires_at
         FROM offers
         WHERE order_id = $1 AND status = 'pending'`,
        [orderId],
      );
      if (pendingRes.rowCount > 0) {
        await client.query('ROLLBACK');
        return { status: 'skipped', reason: 'pending_offer_exists', offerId: pendingRes.rows[0].id };
      }

      // Skip riders who have already been offered this order.
      const priorRes = await client.query(
        'SELECT rider_id FROM offers WHERE order_id = $1',
        [orderId],
      );
      const alreadyOffered = new Set(priorRes.rows.map((row) => row.rider_id));
      const eligible = newCandidates.filter((c) => !alreadyOffered.has(c.riderId));

      for (const candidate of eligible) {
        // 2. Reserve a slot atomically. CHECK (load >= 0 AND load <= capacity) is the hard backstop.
        const reserveRes = await client.query(
          `UPDATE riders
           SET load = load + 1, updated_at = NOW()
           WHERE id = $1 AND load < capacity
           RETURNING id`,
          [candidate.riderId],
        );
        if (reserveRes.rowCount === 0) {
          continue;
        }

        // 3. Insert pending offer expiring in offerTtlSeconds using database clock.
        const offerRes = await client.query(
          `INSERT INTO offers (order_id, rider_id, status, expires_at)
           VALUES ($1, $2, 'pending', NOW() + ($3 * INTERVAL '1 second'))
           RETURNING id, order_id, rider_id, expires_at`,
          [orderId, candidate.riderId, offerTtlSeconds],
        );
        createdOffer = offerRes.rows[0];

        await client.query(
          `INSERT INTO order_events (order_id, event_type, from_status, to_status, actor_id, payload)
           VALUES ($1, 'OFFER_CREATED', 'READY', 'READY', NULL, $2::jsonb)`,
          [
            orderId,
            JSON.stringify({ offer_id: createdOffer.id, rider_id: createdOffer.rider_id }),
          ],
        );
        break;
      }

      if (createdOffer) {
        await client.query('COMMIT');
        break;
      }

      await client.query('ROLLBACK');
    } catch (err) {
      await client.query('ROLLBACK');
      // Partial unique index violation means another worker inserted a pending offer first.
      if (err && err.code === '23505') {
        return { status: 'skipped', reason: 'pending_offer_race' };
      }
      throw err;
    } finally {
      client.release();
    }

    // Stop widening if Redis returned fewer raw entries than requested (no more riders in radius).
    if (rawCount < limit) {
      break;
    }
  }

  if (!createdOffer) {
    shouldRetry = true;
  }

  // Schedule jobs strictly AFTER transaction commit.
  if (createdOffer) {
    if (dispatchQueue) {
      await dispatchQueue.add(
        'expire-offer',
        { offerId: createdOffer.id, orderId: createdOffer.order_id },
        {
          delay: offerTtlSeconds * 1000,
          jobId: `expire-${createdOffer.id}`,
        },
      );
    }
    return { status: 'offered', offer: createdOffer };
  }

  if (shouldRetry && dispatchQueue) {
    await dispatchQueue.add(
      'dispatch-order',
      { orderId },
      {
        delay: retryDelayMs,
        jobId: `dispatch-${orderId}-retry-${Math.floor(now() / retryDelayMs)}`,
      },
    );
  }

  return { status: 'no_rider_available', retried: Boolean(shouldRetry && dispatchQueue) };
}

/**
 * Expire a pending offer. Only if a row flips from pending -> expired do we
 * release the reserved rider slot and enqueue dispatch for the next rider.
 */
async function expireOffer({ pool, dispatchQueue, offerId, orderId }) {
  const client = await pool.connect();
  let expiredOffer = null;
  let shouldRedispatch = false;
  try {
    await client.query('BEGIN');

    // Lock orders row first to serialize against accept / cancel / dispatch.
    const orderRes = await client.query(
      `SELECT id, status, rider_id
       FROM orders
       WHERE id = $1
       FOR UPDATE`,
      [orderId],
    );
    const order = orderRes.rows[0];

    const expireRes = await client.query(
      `UPDATE offers
       SET status = 'expired', responded_at = NOW()
       WHERE id = $1 AND order_id = $2 AND status = 'pending'
       RETURNING id, order_id, rider_id`,
      [offerId, orderId],
    );

    if (expireRes.rowCount === 0) {
      await client.query('ROLLBACK');
      return { status: 'skipped', reason: 'not_pending' };
    }

    expiredOffer = expireRes.rows[0];

    // Release the slot reserved during dispatch exactly once.
    await client.query(
      `UPDATE riders
       SET load = GREATEST(load - 1, 0), updated_at = NOW()
       WHERE id = $1`,
      [expiredOffer.rider_id],
    );

    await client.query(
      `INSERT INTO order_events (order_id, event_type, from_status, to_status, actor_id, payload)
       VALUES ($1, 'OFFER_EXPIRED', $2, $2, NULL, $3::jsonb)`,
      [
        orderId,
        order?.status || 'READY',
        JSON.stringify({ offer_id: offerId, rider_id: expiredOffer.rider_id }),
      ],
    );

    shouldRedispatch = Boolean(order && order.status === 'READY' && order.rider_id === null);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  if (shouldRedispatch && dispatchQueue) {
    await dispatchQueue.add(
      'dispatch-order',
      { orderId },
      { jobId: `dispatch-${orderId}-after-${offerId}` },
    );
  }

  return { status: 'expired', offerId, riderId: expiredOffer.rider_id, redispatched: shouldRedispatch };
}

/**
 * Recover READY orders with no rider and no live pending offer so a lost job
 * or worker restart cannot strand them.
 */
async function sweepStrandedOrders({ pool, dispatchQueue, now = () => Date.now() }) {
  // First expire any overdue pending offers whose delayed expiry job was lost.
  const overdueRes = await pool.query(
    `SELECT id, order_id
     FROM offers
     WHERE status = 'pending' AND expires_at <= NOW()`,
  );
  for (const row of overdueRes.rows) {
    await expireOffer({ pool, dispatchQueue, offerId: row.id, orderId: row.order_id });
  }

  // Then enqueue dispatch for any READY order with no rider and no live pending offer.
  const strandedRes = await pool.query(
    `SELECT o.id
     FROM orders o
     WHERE o.status = 'READY'
       AND o.rider_id IS NULL
       AND NOT EXISTS (
         SELECT 1
         FROM offers f
         WHERE f.order_id = o.id
           AND f.status = 'pending'
           AND f.expires_at > NOW()
       )`,
  );

  const enqueued = [];
  for (const row of strandedRes.rows) {
    if (dispatchQueue) {
      await dispatchQueue.add(
        'dispatch-order',
        { orderId: row.id },
        { jobId: `dispatch-${row.id}-sweep-${Math.floor(now() / 5_000)}` },
      );
    }
    enqueued.push(row.id);
  }

  return { expiredCount: overdueRes.rowCount, enqueued };
}

function startDispatchSweeper({ pool, dispatchQueue, intervalMs = 30_000, now = () => Date.now() }) {
  const runSweep = () => {
    sweepStrandedOrders({ pool, dispatchQueue, now }).catch((err) => {
      console.error(
        JSON.stringify({ level: 'error', component: 'dispatch-sweeper', message: err.message }),
      );
    });
  };

  // Run once immediately on startup so orders/offers stranded across a Redis restart recover fast.
  // Note: we intentionally do NOT backfill riders.lat/lng from Postgres into Redis because
  // live 5s pings are not written to Postgres; waiting for the next ping avoids dispatching to stale/offline riders.
  runSweep();

  const timer = setInterval(runSweep, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

module.exports = {
  DEFAULT_DISPATCH_RADIUS_KM,
  DEFAULT_OFFER_TTL_SECONDS,
  DEFAULT_RETRY_DELAY_MS,
  dispatchOrder,
  expireOffer,
  sweepStrandedOrders,
  startDispatchSweeper,
};
