const DELAY_REASONS = Object.freeze([
  'PAYMENT_PENDING',
  'KITCHEN_SLOW',
  'NO_RIDER_AVAILABLE',
  'OFFERS_TIMING_OUT',
  'TRAVEL_SLOW',
  'ON_TIME',
]);

const DEFAULT_KITCHEN_SLOW_MINUTES = 20;
const DEFAULT_TRAVEL_SLOW_MINUTES = 25;

/**
 * Deterministic delay-reason classification computed strictly in code from
 * order state and order_events (never delegated to the LLM).
 */
function classifyDelayReason(
  order,
  events = [],
  {
    nowMs = Date.now(),
    kitchenSlowMinutes = DEFAULT_KITCHEN_SLOW_MINUTES,
    travelSlowMinutes = DEFAULT_TRAVEL_SLOW_MINUTES,
  } = {},
) {
  if (!order) return 'ON_TIME';

  if (order.status === 'PLACED' && order.payment_status !== 'paid') {
    return 'PAYMENT_PENDING';
  }

  if (order.status === 'READY' && !order.rider_id) {
    const expiredOffers = events.filter((e) => e.event_type === 'OFFER_EXPIRED');
    if (expiredOffers.length > 0) {
      return 'OFFERS_TIMING_OUT';
    }
    return 'NO_RIDER_AVAILABLE';
  }

  if (order.status === 'ACCEPTED') {
    const acceptedEvent = [...events]
      .reverse()
      .find((e) => e.to_status === 'ACCEPTED' || e.event_type === 'ORDER_ACCEPTED');
    const sinceMs = acceptedEvent
      ? new Date(acceptedEvent.created_at).getTime()
      : new Date(order.updated_at || order.created_at).getTime();
    if (nowMs - sinceMs >= kitchenSlowMinutes * 60_000) {
      return 'KITCHEN_SLOW';
    }
  }

  if (order.status === 'PICKED_UP') {
    const pickedEvent = [...events]
      .reverse()
      .find((e) => e.to_status === 'PICKED_UP');
    const sinceMs = pickedEvent
      ? new Date(pickedEvent.created_at).getTime()
      : new Date(order.updated_at || order.created_at).getTime();
    if (nowMs - sinceMs >= travelSlowMinutes * 60_000) {
      return 'TRAVEL_SLOW';
    }
  }

  return 'ON_TIME';
}

module.exports = { DELAY_REASONS, classifyDelayReason };
