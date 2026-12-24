const DEFAULT_ROAD_FACTOR = 1.3;
const DEFAULT_SPEED_KMH = 20;

const DEFAULT_PREP_MINUTES = Object.freeze({
  PLACED: 15,
  ACCEPTED: 10,
  READY: 0,
});

function haversineKm(a, b) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const sinLat = Math.sin(dLat / 2);
  const sinLng = Math.sin(dLng / 2);
  const h =
    sinLat * sinLat +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * sinLng * sinLng;
  return 6371 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

function travelMinutes(from, to, { roadFactor = DEFAULT_ROAD_FACTOR, speedKmh = DEFAULT_SPEED_KMH } = {}) {
  const roadKm = haversineKm(from, to) * roadFactor;
  return (roadKm / speedKmh) * 60;
}

/**
 * Compute order ETA using haversine distance * roadFactor at speedKmh.
 * - No rider / no rider location -> clearly labelled null estimate.
 * - Before pickup -> max(foodReadyAt, riderArrivalAt) + travel(restaurant -> customer).
 * - After pickup (PICKED_UP) -> travel(rider -> customer) only.
 */
function calculateEta({
  status,
  riderLocation,
  restaurantLocation,
  deliveryLocation,
  foodReadyAtMs = null,
  roadFactor = DEFAULT_ROAD_FACTOR,
  speedKmh = DEFAULT_SPEED_KMH,
  nowMs = Date.now(),
}) {
  if (status === 'DELIVERED') {
    return { eta_minutes: 0, estimated_at: null, basis: 'delivered' };
  }

  if (status === 'CANCELLED') {
    return { eta_minutes: null, estimated_at: null, basis: 'cancelled' };
  }

  if (!riderLocation || riderLocation.lat == null || riderLocation.lng == null) {
    return { eta_minutes: null, estimated_at: null, basis: 'no_rider_assigned' };
  }

  if (status === 'PICKED_UP') {
    const legMin = travelMinutes(riderLocation, deliveryLocation, { roadFactor, speedKmh });
    const estimatedAt = nowMs + legMin * 60_000;
    return {
      eta_minutes: Math.max(1, Math.ceil(legMin)),
      estimated_at: new Date(estimatedAt).toISOString(),
      basis: 'post_pickup_rider_to_customer',
    };
  }

  // Before pickup: take the later of food-ready time and rider arrival at restaurant.
  const defaultPrep = DEFAULT_PREP_MINUTES[status] ?? 10;
  const readyAt = foodReadyAtMs ?? nowMs + defaultPrep * 60_000;
  const riderToRestMin = travelMinutes(riderLocation, restaurantLocation, { roadFactor, speedKmh });
  const riderArrivalAt = nowMs + riderToRestMin * 60_000;
  const pickupAt = Math.max(readyAt, riderArrivalAt);
  const restToCustMin = travelMinutes(restaurantLocation, deliveryLocation, { roadFactor, speedKmh });
  const estimatedAt = pickupAt + restToCustMin * 60_000;
  const totalMin = (estimatedAt - nowMs) / 60_000;

  return {
    eta_minutes: Math.max(1, Math.ceil(totalMin)),
    estimated_at: new Date(estimatedAt).toISOString(),
    basis: readyAt >= riderArrivalAt ? 'pre_pickup_food_ready' : 'pre_pickup_rider_arrival',
  };
}

module.exports = {
  DEFAULT_ROAD_FACTOR,
  DEFAULT_SPEED_KMH,
  haversineKm,
  travelMinutes,
  calculateEta,
};
