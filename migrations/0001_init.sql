-- D1 holds event metadata and order history (reporting). The live seat state
-- lives in the InventoryDO; D1 is eventually consistent with it.
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  venue TEXT NOT NULL,
  starts_at INTEGER NOT NULL,
  on_sale_at INTEGER NOT NULL,
  demo_mode INTEGER NOT NULL DEFAULT 0,
  max_active INTEGER NOT NULL DEFAULT 100,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS orders (
  order_id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  seat_ids TEXT NOT NULL,       -- JSON array
  total_cents INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_orders_event ON orders(event_id);
