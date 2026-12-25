const RIDERS_GEO_KEY = 'riders:geo';
const RIDERS_LAST_SEEN_KEY = 'riders:last_seen';
const RIDER_OFFLINE_MS = 60_000;

function trackingChannelForOrder(orderId) {
  return `order:${orderId}:tracking`;
}

/**
 * Record a rider's GPS ping and publish to active order tracking channels
 * in a single Redis pipeline (no Postgres write per ping).
 */
async function recordRiderLocation({
  redis,
  riderId,
  lat,
  lng,
  activeOrderIds = [],
  now = () => Date.now(),
}) {
  const ts = now();
  const pipeline = redis.pipeline();

  // Redis GEOADD takes longitude first, then latitude.
  pipeline.geoadd(RIDERS_GEO_KEY, lng, lat, riderId);
  pipeline.zadd(RIDERS_LAST_SEEN_KEY, ts, riderId);

  for (const orderId of activeOrderIds) {
    pipeline.publish(
      trackingChannelForOrder(orderId),
      JSON.stringify({
        type: 'rider_location',
        order_id: orderId,
        rider_id: riderId,
        lat,
        lng,
        ts,
      }),
    );
  }

  await pipeline.exec();
  return { ts, publishedOrders: activeOrderIds.length };
}

/**
 * Return online riders within `radiusKm` of `(lat, lng)`, sorted by ascending distance.
 * Excludes any rider silent for more than 60 seconds even before the sweeper runs.
 */
async function findOnlineRidersPage({
  redis,
  lat,
  lng,
  radiusKm = 5,
  maxCandidates = 20,
  now = () => Date.now(),
}) {
  const raw = await redis.geosearch(
    RIDERS_GEO_KEY,
    'FROMLONLAT',
    lng,
    lat,
    'BYRADIUS',
    radiusKm,
    'km',
    'WITHDIST',
    'ASC',
    'COUNT',
    maxCandidates,
  );

  if (!raw || raw.length === 0) {
    return { riders: [], rawCount: 0 };
  }

  const candidates = raw.map(([riderId, distStr]) => ({
    riderId,
    distanceKm: Number(distStr),
  }));

  const scores = await redis.zmscore(
    RIDERS_LAST_SEEN_KEY,
    ...candidates.map((c) => c.riderId),
  );

  const cutoff = now() - RIDER_OFFLINE_MS;
  const riders = candidates.filter((_candidate, idx) => {
    const score = scores[idx];
    return score !== null && score !== undefined && Number(score) >= cutoff;
  });

  return { riders, rawCount: raw.length };
}

async function findOnlineRidersNear(options) {
  const { riders } = await findOnlineRidersPage(options);
  return riders;
}

/**
 * Remove riders silent for more than 60 seconds from both the GEO index and last-seen sorted set.
 */
async function sweepOfflineRiders({ redis, now = () => Date.now() }) {
  const cutoff = now() - RIDER_OFFLINE_MS;
  // Exclusive upper bound via "(cutoff" removes strictly older timestamps.
  const staleIds = await redis.zrangebyscore(RIDERS_LAST_SEEN_KEY, '-inf', `(${cutoff}`);

  if (!staleIds || staleIds.length === 0) {
    return { removed: [] };
  }

  const pipeline = redis.pipeline();
  // Redis GEO sets are stored as sorted sets, so ZREM removes members cleanly.
  pipeline.zrem(RIDERS_GEO_KEY, ...staleIds);
  pipeline.zrem(RIDERS_LAST_SEEN_KEY, ...staleIds);
  await pipeline.exec();

  return { removed: staleIds };
}

/**
 * Start a periodic background sweeper for offline riders.
 * Returns a stop() function for graceful shutdown.
 */
function startOfflineRiderSweeper({ redis, intervalMs = 30_000, now = () => Date.now() }) {
  const timer = setInterval(() => {
    sweepOfflineRiders({ redis, now }).catch((err) => {
      console.error(
        JSON.stringify({ level: 'error', component: 'rider-sweeper', message: err.message }),
      );
    });
  }, intervalMs);

  // Do not hold the Node event loop open during shutdown.
  timer.unref();
  return () => clearInterval(timer);
}

module.exports = {
  RIDERS_GEO_KEY,
  RIDERS_LAST_SEEN_KEY,
  RIDER_OFFLINE_MS,
  trackingChannelForOrder,
  recordRiderLocation,
  findOnlineRidersPage,
  findOnlineRidersNear,
  sweepOfflineRiders,
  startOfflineRiderSweeper,
};
