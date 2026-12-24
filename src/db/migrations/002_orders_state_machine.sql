-- 002_orders_state_machine.sql
-- Align order statuses with the lifecycle state machine and add items storage.

ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_status_check;

ALTER TABLE orders
  ALTER COLUMN status SET DEFAULT 'PLACED',
  ALTER COLUMN delivery_address DROP NOT NULL,
  ALTER COLUMN delivery_address SET DEFAULT '',
  ADD COLUMN IF NOT EXISTS items JSONB NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE orders
  ADD CONSTRAINT orders_status_check CHECK (
    status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')
  );
