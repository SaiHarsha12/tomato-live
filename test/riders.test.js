const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const request = require('supertest');
const { createApp } = require('../src/app');
const { signToken } = require('../src/lib/auth');
const {
  RIDERS_GEO_KEY,
  RIDERS_LAST_SEEN_KEY,
  trackingChannelForOrder,
  findOnlineRidersNear,
  sweepOfflineRiders,
} = require('../src/modules/riders/location');

const JWT_SECRET = 'test-secret-that-is-at-least-32-chars-long';

function haversineKm(lat1, lng1, lat2, lng2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function makeFakeRedis() {
  const geo = new Map(); // member -> { lng, lat }
  const lastSeen = new Map(); // member -> timestamp ms
  const counters = new Map();
  const published = [];
  let pipelineExecCount = 0;
  let locationPipelineCount = 0;

  return {
    geo,
    lastSeen,
    published,
    get pipelineExecCount() {
      return pipelineExecCount;
    },
    get locationPipelineCount() {
      return locationPipelineCount;
    },
    pipeline() {
      const ops = [];
      let isLocationPipeline = false;
      const pipe = {
        incr(key) {
          ops.push(() => {
            const next = (counters.get(key) || 0) + 1;
            counters.set(key, next);
            return [null, next];
          });
          return pipe;
        },
        pexpire() {
          ops.push(() => [null, 1]);
          return pipe;
        },
        geoadd(key, lng, lat, member) {
          isLocationPipeline = true;
          ops.push(() => {
            if (key === RIDERS_GEO_KEY) geo.set(member, { lng, lat });
            return [null, 1];
          });
          return pipe;
        },
        zadd(key, score, member) {
          ops.push(() => {
            if (key === RIDERS_LAST_SEEN_KEY) lastSeen.set(member, Number(score));
            return [null, 1];
          });
          return pipe;
        },
        publish(channel, message) {
          ops.push(() => {
            published.push({ channel, message: JSON.parse(message) });
            return [null, 1];
          });
          return pipe;
        },
        zrem(key, ...members) {
          ops.push(() => {
            const target = key === RIDERS_GEO_KEY ? geo : lastSeen;
            for (const m of members) target.delete(m);
            return [null, members.length];
          });
          return pipe;
        },
        async exec() {
          pipelineExecCount += 1;
          if (isLocationPipeline) locationPipelineCount += 1;
          return ops.map((op) => op());
        },
      };
      return pipe;
    },
    async geosearch(key, _fromLonLat, lng, lat, _byRadius, radiusKm) {
      if (key !== RIDERS_GEO_KEY) return [];
      const hits = [];
      for (const [member, pos] of geo.entries()) {
        const dist = haversineKm(lat, lng, pos.lat, pos.lng);
        if (dist <= radiusKm) {
          hits.push([member, dist.toFixed(4)]);
        }
      }
      hits.sort((a, b) => Number(a[1]) - Number(b[1]));
      return hits;
    },
    async zmscore(key, ...members) {
      if (key !== RIDERS_LAST_SEEN_KEY) return members.map(() => null);
      return members.map((m) => (lastSeen.has(m) ? String(lastSeen.get(m)) : null));
    },
    async zrangebyscore(key, _min, maxExpr) {
      if (key !== RIDERS_LAST_SEEN_KEY) return [];
      const exclusive = String(maxExpr).startsWith('(');
      const maxVal = Number(exclusive ? String(maxExpr).slice(1) : maxExpr);
      const out = [];
      for (const [member, score] of lastSeen.entries()) {
        if (exclusive ? score < maxVal : score <= maxVal) out.push(member);
      }
      return out;
    },
  };
}

function makeFakePool(riders, activeOrdersByRider) {
  const queries = [];
  return {
    queries,
    async query(sql, params = []) {
      queries.push(sql);
      if (sql.includes('FROM riders')) {
        const rider = riders.get(params[0]);
        return { rows: rider ? [rider] : [], rowCount: rider ? 1 : 0 };
      }
      if (sql.includes('FROM orders')) {
        const list = activeOrdersByRider.get(params[0]) || [];
        return { rows: list.map((id) => ({ id })), rowCount: list.length };
      }
      throw new Error(`Unexpected query: ${sql}`);
    },
  };
}

test('POST /api/riders/:id/location enforces ownership, validates coords, uses 1 pipeline, and does no DB writes', async () => {
  const riderId = crypto.randomUUID();
  const riderUserId = crypto.randomUUID();
  const otherUserId = crypto.randomUUID();
  const activeOrderId = crypto.randomUUID();

  const riders = new Map([[riderId, { id: riderId, user_id: riderUserId }]]);
  const activeOrders = new Map([[riderId, [activeOrderId]]]);
  const pool = makeFakePool(riders, activeOrders);
  const redis = makeFakeRedis();

  let fakeNow = 1_700_000_000_000;
  const app = createApp({ pool, redis, jwtSecret: JWT_SECRET, now: () => fakeNow });

  const riderToken = signToken({ id: riderUserId, role: 'rider' }, JWT_SECRET);
  const otherRiderToken = signToken({ id: otherUserId, role: 'rider' }, JWT_SECRET);

  // Wrong rider gets 403
  const forbidden = await request(app)
    .post(`/api/riders/${riderId}/location`)
    .set('Authorization', `Bearer ${otherRiderToken}`)
    .send({ lat: 12.9716, lng: 77.5946 });
  assert.equal(forbidden.status, 403);

  // Invalid coordinates get 400
  const badInput = await request(app)
    .post(`/api/riders/${riderId}/location`)
    .set('Authorization', `Bearer ${riderToken}`)
    .send({ lat: 120, lng: 77.5946 });
  assert.equal(badInput.status, 400);

  // Valid ping
  const ok = await request(app)
    .post(`/api/riders/${riderId}/location`)
    .set('Authorization', `Bearer ${riderToken}`)
    .send({ lat: 12.9716, lng: 77.5946 });

  assert.equal(ok.status, 200);
  assert.equal(ok.body.ts, fakeNow);
  assert.equal(ok.body.published_orders, 1);

  // Single location pipeline executed, geo + last_seen + publish populated
  assert.equal(redis.locationPipelineCount, 1);
  assert.deepEqual(redis.geo.get(riderId), { lat: 12.9716, lng: 77.5946 });
  assert.equal(redis.lastSeen.get(riderId), fakeNow);
  assert.equal(redis.published.length, 1);
  assert.equal(redis.published[0].channel, trackingChannelForOrder(activeOrderId));
  assert.equal(redis.published[0].message.rider_id, riderId);

  // Zero Postgres writes (no INSERT/UPDATE/DELETE)
  const writeQueries = pool.queries.filter((sql) => /\b(INSERT|UPDATE|DELETE)\b/i.test(sql));
  assert.equal(writeQueries.length, 0);
});

test('60-second offline cutoff excludes silent riders, sorts by distance, and sweeper removes them', async () => {
  const riderCloseId = crypto.randomUUID();
  const riderCloseUser = crypto.randomUUID();
  const riderFarId = crypto.randomUUID();
  const riderFarUser = crypto.randomUUID();

  const riders = new Map([
    [riderCloseId, { id: riderCloseId, user_id: riderCloseUser }],
    [riderFarId, { id: riderFarId, user_id: riderFarUser }],
  ]);
  const pool = makeFakePool(riders, new Map());
  const redis = makeFakeRedis();

  let fakeNow = 1_000_000;
  const clock = () => fakeNow;
  const app = createApp({ pool, redis, jwtSecret: JWT_SECRET, now: clock });

  const closeToken = signToken({ id: riderCloseUser, role: 'rider' }, JWT_SECRET);
  const farToken = signToken({ id: riderFarUser, role: 'rider' }, JWT_SECRET);

  const origin = { lat: 12.9716, lng: 77.5946 };

  // Both riders ping at t = 0
  await request(app)
    .post(`/api/riders/${riderCloseId}/location`)
    .set('Authorization', `Bearer ${closeToken}`)
    .send({ lat: 12.975, lng: 77.5946 }); // ~0.38 km

  await request(app)
    .post(`/api/riders/${riderFarId}/location`)
    .set('Authorization', `Bearer ${farToken}`)
    .send({ lat: 12.985, lng: 77.5946 }); // ~1.49 km

  const initial = await findOnlineRidersNear({
    redis,
    lat: origin.lat,
    lng: origin.lng,
    radiusKm: 5,
    now: clock,
  });
  assert.deepEqual(
    initial.map((r) => r.riderId),
    [riderCloseId, riderFarId],
  );
  assert.ok(initial[0].distanceKm < initial[1].distanceKm);

  // At t = 40s, only far rider pings again
  fakeNow = 1_040_000;
  await request(app)
    .post(`/api/riders/${riderFarId}/location`)
    .set('Authorization', `Bearer ${farToken}`)
    .send({ lat: 12.985, lng: 77.5946 });

  // At t = 59s, close rider is still online (59s < 60s)
  fakeNow = 1_059_000;
  const at59 = await findOnlineRidersNear({ redis, ...origin, radiusKm: 5, now: clock });
  assert.equal(at59.length, 2);

  // At t = 61s, close rider is excluded even BEFORE sweeper runs
  fakeNow = 1_061_000;
  const at61 = await findOnlineRidersNear({ redis, ...origin, radiusKm: 5, now: clock });
  assert.deepEqual(at61.map((r) => r.riderId), [riderFarId]);
  assert.equal(redis.geo.has(riderCloseId), true);

  // Sweeper removes only the offline rider from both geo and last_seen
  const swept = await sweepOfflineRiders({ redis, now: clock });
  assert.deepEqual(swept.removed, [riderCloseId]);
  assert.equal(redis.geo.has(riderCloseId), false);
  assert.equal(redis.lastSeen.has(riderCloseId), false);
  assert.equal(redis.geo.has(riderFarId), true);
  assert.equal(redis.lastSeen.has(riderFarId), true);
});
