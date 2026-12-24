-- 003_support_delay_reasons.sql
-- Stores server-classified delay reasons from support queries for ops visibility.

CREATE TABLE IF NOT EXISTS support_delay_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  customer_id UUID NOT NULL REFERENCES users(id),
  reason TEXT NOT NULL CHECK (
    reason IN (
      'PAYMENT_PENDING',
      'KITCHEN_SLOW',
      'NO_RIDER_AVAILABLE',
      'OFFERS_TIMING_OUT',
      'TRAVEL_SLOW',
      'ON_TIME'
    )
  ),
  question TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('llm', 'fallback')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_support_delay_logs_reason ON support_delay_logs (reason);
CREATE INDEX IF NOT EXISTS idx_support_delay_logs_order_id ON support_delay_logs (order_id);
