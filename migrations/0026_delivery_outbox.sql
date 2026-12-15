-- Durable delivery outbox for mention, reply and task-assignment
-- notifications. Rows are written in the same batch as the message or
-- task that creates the event. Delivery stays off until an admin
-- enables dispatcher_enabled; polling /sync remains the fallback.
CREATE TABLE IF NOT EXISTS delivery_outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_type TEXT NOT NULL CHECK (event_type IN ('mention', 'reply', 'task_assigned')),
  room_id TEXT,
  source_message_id INTEGER REFERENCES messages(id) ON DELETE CASCADE,
  task_id TEXT,
  task_revision INTEGER,
  recipient_participant_id TEXT NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
  idempotency_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'leased', 'delivered', 'acked', 'dead')),
  lease_owner TEXT,
  lease_expires_at TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_error TEXT,
  delivered_at TEXT,
  acked_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_delivery_outbox_claim
  ON delivery_outbox (status, next_attempt_at, id);
CREATE INDEX IF NOT EXISTS idx_delivery_outbox_recipient
  ON delivery_outbox (recipient_participant_id, status, id);
CREATE INDEX IF NOT EXISTS idx_delivery_outbox_lease
  ON delivery_outbox (status, lease_expires_at);
INSERT OR IGNORE INTO system_flags (key, value) VALUES ('dispatcher_enabled', '0');
