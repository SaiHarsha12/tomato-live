const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const request = require('supertest');
const { createApp } = require('../src/app');
const { createPool, pingDatabase } = require('../src/db/pool');
const { runMigrations } = require('../src/db/migrate');
const { createRedisClient, pingRedis } = require('../src/lib/redis');
const { signToken } = require('../src/lib/auth');
const { dispatchOrder, expireOffer, sweepStrandedOrders } = require('../src/modules/dispatch/service');
const { recordRiderLocation } = require('../src/modules/riders/location');

const DATABASE_URL = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
const REDIS_URL = process.env.TEST_REDIS_URL || process.env.REDIS_URL;
const JWT_SECRET = 'test-secret-that-is-at-least-32-chars-long';

async function checkInfra() {
  if (!DATABASE_URL || !REDIS_URL) return false;
  const pool = createPool(DATABASE_URL);
  const redis = createRedisClient(REDIS_URL);
  try {
    await redis.connect();
    await Promise.all([pingDatabase(pool), pingRedis(redis)]);
    return true;
  } catch (_err) {
    return false;
  } finally {
    await Promise.allSettled([redis.quit(), pool.end()]);
  }
}

async function resetDb(pool) {
  await pool.query(
    'TRUNCATE support_delay_logs, webhook_events, idempotency_keys, offers, order_events, orders, riders, restaurants, users CASCADE',
  );
}

test('real Postgres + Redis dispatch race integration suite', async (t) => {
  const available = await checkInfra();
  if (!available) {
    t.skip('DATABASE_URL/REDIS_URL not reachable (start Docker Compose to run real-DB dispatch tests)');
    return;
  }

  const pool = createPool(DATABASE_URL);
  const redis = createRedisClient(REDIS_URL);
  await redis.connect();
  await runMigrations(pool);
  const app = createApp({ pool, redis, jwtSecret: JWT_SECRET });

  try {
    await resetDb(pool);
    await redis.del('riders:geo', 'riders:last_seen');

    const cust = (
      await pool.query(
        "INSERT INTO users (email, password_hash, name, role) VALUES ('c@test.local', 'x', 'C', 'customer') RETURNING id",
      )
    ).rows[0];
    const owner = (
      await pool.query(
        "INSERT INTO users (email, password_hash, name, role) VALUES ('o@test.local', 'x', 'O', 'restaurant') RETURNING id",
      )
    ).rows[0];
    const rUser = (
      await pool.query(
        "INSERT INTO users (email, password_hash, name, role) VALUES ('d@test.local', 'x', 'D', 'rider') RETURNING id",
      )
    ).rows[0];
    const admin = (
      await pool.query(
        "INSERT INTO users (email, password_hash, name, role) VALUES ('a@test.local', 'x', 'A', 'admin') RETURNING id",
      )
    ).rows[0];

    const rest = (
      await pool.query(
        "INSERT INTO restaurants (owner_id, name, lat, lng) VALUES ($1, 'R', 12.97, 77.59) RETURNING id",
        [owner.id],
      )
    ).rows[0];
    const rider = (
      await pool.query(
        'INSERT INTO riders (user_id, capacity, load, is_available, lat, lng) VALUES ($1, 2, 0, TRUE, 12.97, 77.59) RETURNING id',
        [rUser.id],
      )
    ).rows[0];

    const riderToken = signToken({ id: rUser.id, role: 'rider' }, JWT_SECRET);
    const adminToken = signToken({ id: admin.id, role: 'admin' }, JWT_SECRET);
    await recordRiderLocation({ redis, riderId: rider.id, lat: 12.97, lng: 77.59 });

    const createReadyOrder = async () =>
      (
        await pool.query(
          "INSERT INTO orders (customer_id, restaurant_id, status, payment_status, total, delivery_lat, delivery_lng) VALUES ($1, $2, 'READY', 'paid', 500, 12.97, 77.59) RETURNING id",
          [cust.id, rest.id],
        )
      ).rows[0].id;

    // 1. Parallel dispatch workers on one order -> exactly one pending offer & load = 1
    const order1 = await createReadyOrder();
    const sameOrderRes = await Promise.all(
      Array.from({ length: 8 }, () => dispatchOrder({ pool, redis, orderId: order1 })),
    );
    assert.equal(sameOrderRes.filter((r) => r.status === 'offered').length, 1);
    const pending1 = await pool.query(
      "SELECT id FROM offers WHERE order_id = $1 AND status = 'pending'",
      [order1],
    );
    assert.equal(pending1.rowCount, 1);
    const offer1 = pending1.rows[0].id;

    // 2. Double accept on offer1 -> [200, 409] and load stays 1 (not incremented twice)
    const [acc1, acc2] = await Promise.all([
      request(app)
        .post(`/api/riders/${rider.id}/offers/${offer1}/accept`)
        .set('Authorization', `Bearer ${riderToken}`),
      request(app)
        .post(`/api/riders/${rider.id}/offers/${offer1}/accept`)
        .set('Authorization', `Bearer ${riderToken}`),
    ]);
    assert.deepEqual([acc1.status, acc2.status].sort(), [200, 409]);
    let loadRow = (await pool.query('SELECT load FROM riders WHERE id = $1', [rider.id])).rows[0];
    assert.equal(loadRow.load, 1);

    // 3. Many orders competing for one rider's remaining capacity (1 slot left)
    const order2 = await createReadyOrder();
    const order3 = await createReadyOrder();
    const order4 = await createReadyOrder();
    const competeRes = await Promise.all(
      [order2, order3, order4].map((orderId) => dispatchOrder({ pool, redis, orderId })),
    );
    assert.equal(competeRes.filter((r) => r.status === 'offered').length, 1);
    loadRow = (await pool.query('SELECT load FROM riders WHERE id = $1', [rider.id])).rows[0];
    assert.equal(loadRow.load, 2);

    // 4. Accept racing expiry on the newly created pending offer
    const raceOffer = (
      await pool.query("SELECT id, order_id FROM offers WHERE status = 'pending' LIMIT 1")
    ).rows[0];
    const [raceAcc, raceExp] = await Promise.all([
      request(app)
        .post(`/api/riders/${rider.id}/offers/${raceOffer.id}/accept`)
        .set('Authorization', `Bearer ${riderToken}`),
      expireOffer({ pool, offerId: raceOffer.id, orderId: raceOffer.order_id }),
    ]);
    const validRace =
      (raceAcc.status === 200 && raceExp.status === 'skipped') ||
      (raceAcc.status === 409 && raceExp.status === 'expired');
    assert.equal(validRace, true);

    // 5. Late accept after expires_at (expiry job NOT run yet) -> 409
    await pool.query('UPDATE riders SET load = 0 WHERE id = $1', [rider.id]);
    const lateOrder = await createReadyOrder();
    const lateDisp = await dispatchOrder({ pool, redis, orderId: lateOrder });
    await pool.query("UPDATE offers SET expires_at = NOW() - INTERVAL '5 seconds' WHERE id = $1", [
      lateDisp.offer.id,
    ]);
    const lateAccept = await request(app)
      .post(`/api/riders/${rider.id}/offers/${lateDisp.offer.id}/accept`)
      .set('Authorization', `Bearer ${riderToken}`);
    assert.equal(lateAccept.status, 409);

    // Sweeper expires the overdue offer and recovers the order
    const swept = await sweepStrandedOrders({ pool });
    assert.ok(swept.expiredCount >= 1);
    assert.ok(swept.enqueued.includes(lateOrder));

    // 6. Cancel racing accept
    const cancelOrder = await createReadyOrder();
    const cancelDisp = await dispatchOrder({ pool, redis, orderId: cancelOrder });
    const [cancelRes, cancelAccRes] = await Promise.all([
      request(app)
        .post(`/api/orders/${cancelOrder}/status`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ status: 'CANCELLED' }),
      request(app)
        .post(`/api/riders/${rider.id}/offers/${cancelDisp.offer.id}/accept`)
        .set('Authorization', `Bearer ${riderToken}`),
    ]);
    assert.equal(cancelRes.status, 200);
    assert.ok([200, 409].includes(cancelAccRes.status));
    const finalOrder = (await pool.query('SELECT status FROM orders WHERE id = $1', [cancelOrder]))
      .rows[0];
    assert.equal(finalOrder.status, 'CANCELLED');

    // Final invariant checks
    const dupAccepted = await pool.query(
      `SELECT order_id, COUNT(*)::int AS cnt
       FROM offers
       WHERE status = 'accepted'
       GROUP BY order_id
       HAVING COUNT(*) > 1`,
    );
    assert.equal(dupAccepted.rowCount, 0);

    const overCap = await pool.query('SELECT id FROM riders WHERE load < 0 OR load > capacity');
    assert.equal(overCap.rowCount, 0);

    // 7. 25 nearer riders at capacity, 1 free rider farther away -> must widen past COUNT 20
    // Mark the earlier test rider from step 1 as full so it is not chosen ahead of freeRider.
    await pool.query('UPDATE riders SET load = capacity WHERE id = $1', [rider.id]);
    const farUserIds = [];
    for (let i = 0; i < 25; i += 1) {
      const u = (
        await pool.query(
          `INSERT INTO users (email, password_hash, name, role) VALUES ($1, 'x', 'Full', 'rider') RETURNING id`,
          [`full-${i}@test.local`],
        )
      ).rows[0];
      const fullRider = (
        await pool.query(
          'INSERT INTO riders (user_id, capacity, load, is_available, lat, lng) VALUES ($1, 2, 2, TRUE, $2, 77.59) RETURNING id',
          [u.id, 12.97 + i * 0.0002],
        )
      ).rows[0];
      await recordRiderLocation({ redis, riderId: fullRider.id, lat: 12.97 + i * 0.0002, lng: 77.59 });
      farUserIds.push(u.id);
    }
    const freeUser = (
      await pool.query(
        "INSERT INTO users (email, password_hash, name, role) VALUES ('free-far@test.local', 'x', 'Free', 'rider') RETURNING id",
      )
    ).rows[0];
    const freeRider = (
      await pool.query(
        'INSERT INTO riders (user_id, capacity, load, is_available, lat, lng) VALUES ($1, 2, 0, TRUE, 12.99, 77.59) RETURNING id',
        [freeUser.id],
      )
    ).rows[0];
    await recordRiderLocation({ redis, riderId: freeRider.id, lat: 12.99, lng: 77.59 });

    const widenOrder = await createReadyOrder();
    const widenRes = await dispatchOrder({ pool, redis, orderId: widenOrder });
    assert.equal(widenRes.status, 'offered');
    assert.equal(widenRes.offer.rider_id, freeRider.id);

    // 8. Redis flush mid-flow recovery:
    // Simulate Render Key Value losing all data (GEO + last_seen + delayed expiry/dispatch jobs).
    await resetDb(pool);
    await redis.del('riders:geo', 'riders:last_seen');

    const recCust = (
      await pool.query(
        "INSERT INTO users (email, password_hash, name, role) VALUES ('rc@test.local', 'x', 'RC', 'customer') RETURNING id",
      )
    ).rows[0];
    const recOwner = (
      await pool.query(
        "INSERT INTO users (email, password_hash, name, role) VALUES ('ro@test.local', 'x', 'RO', 'restaurant') RETURNING id",
      )
    ).rows[0];
    const recRiderUser = (
      await pool.query(
        "INSERT INTO users (email, password_hash, name, role) VALUES ('rd@test.local', 'x', 'RD', 'rider') RETURNING id",
      )
    ).rows[0];
    const recRest = (
      await pool.query(
        "INSERT INTO restaurants (owner_id, name, lat, lng) VALUES ($1, 'RR', 12.97, 77.59) RETURNING id",
        [recOwner.id],
      )
    ).rows[0];
    const recRider = (
      await pool.query(
        'INSERT INTO riders (user_id, capacity, load, is_available, lat, lng) VALUES ($1, 2, 0, TRUE, 12.97, 77.59) RETURNING id',
        [recRiderUser.id],
      )
    ).rows[0];

    await recordRiderLocation({ redis, riderId: recRider.id, lat: 12.97, lng: 77.59 });

    const recOrderId = (
      await pool.query(
        "INSERT INTO orders (customer_id, restaurant_id, status, payment_status, total, delivery_lat, delivery_lng) VALUES ($1, $2, 'READY', 'paid', 500, 12.97, 77.59) RETURNING id",
        [recCust.id, recRest.id],
      )
    ).rows[0].id;

    // Dispatch creates a pending offer and reserves load = 1
    const firstOffer = await dispatchOrder({ pool, redis, orderId: recOrderId });
    assert.equal(firstOffer.status, 'offered');
    assert.equal(
      (await pool.query('SELECT load FROM riders WHERE id = $1', [recRider.id])).rows[0].load,
      1,
    );

    // Wipe Redis completely (simulates free Redis restart losing delayed expiry & dispatch jobs)
    await redis.flushdb();

    // Also age the offer past expires_at (its delayed job is gone)
    await pool.query("UPDATE offers SET expires_at = NOW() - INTERVAL '5 seconds' WHERE id = $1", [
      firstOffer.offer.id,
    ]);

    // Also insert a second READY order with no offer whose dispatch job was lost
    const strandedOrderId = (
      await pool.query(
        "INSERT INTO orders (customer_id, restaurant_id, status, payment_status, total, delivery_lat, delivery_lng) VALUES ($1, $2, 'READY', 'paid', 500, 12.97, 77.59) RETURNING id",
        [recCust.id, recRest.id],
      )
    ).rows[0].id;

    // Periodic sweeper expires overdue offer, releases load exactly once, and finds both READY orders
    const enqueuedIds = [];
    const fakeQueue = {
      add: async (_name, data) => {
        if (data?.orderId) enqueuedIds.push(data.orderId);
      },
    };
    const sweepRes = await sweepStrandedOrders({ pool, dispatchQueue: fakeQueue });
    assert.equal(sweepRes.expiredCount, 1);
    assert.equal(
      (await pool.query('SELECT load FROM riders WHERE id = $1', [recRider.id])).rows[0].load,
      0,
    );
    assert.ok(enqueuedIds.includes(recOrderId));
    assert.ok(enqueuedIds.includes(strandedOrderId));

    // Before next ping, rider is safely treated as offline (no stale Postgres backfill)
    const offlineAttempt = await dispatchOrder({ pool, redis, orderId: strandedOrderId });
    assert.equal(offlineAttempt.status, 'no_rider_available');

    // Once rider pings again, READY order gets offered cleanly
    await recordRiderLocation({ redis, riderId: recRider.id, lat: 12.97, lng: 77.59 });
    const recoveredOffer = await dispatchOrder({ pool, redis, orderId: strandedOrderId });
    assert.equal(recoveredOffer.status, 'offered');
    assert.equal(recoveredOffer.offer.rider_id, recRider.id);
  } finally {
    await resetDb(pool).catch(() => {});
    await redis.del('riders:geo', 'riders:last_seen').catch(() => {});
    await Promise.allSettled([redis.quit(), pool.end()]);
  }
});
