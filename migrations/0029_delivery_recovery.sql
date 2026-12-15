-- Dead-letter recovery (#30): durable minimal-metadata alerts,
-- reviewed requeue with audit, and a server-side execution-unknown
-- marker so a requeued unknown delivery cannot silently become a
-- fresh execution on another runner.
ALTER TABLE delivery_outbox ADD COLUMN recovery_generation INTEGER NOT NULL DEFAULT 0;
ALTER TABLE delivery_outbox ADD COLUMN requeue_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE delivery_outbox ADD COLUMN execution_unknown INTEGER NOT NULL DEFAULT 0;
ALTER TABLE delivery_outbox ADD COLUMN last_requeued_at TEXT;
ALTER TABLE delivery_outbox ADD COLUMN last_requeued_by TEXT;
ALTER TABLE delivery_outbox ADD COLUMN last_requeue_reason TEXT;
ALTER TABLE delivery_outbox ADD COLUMN last_recovery_request_id TEXT;

CREATE TABLE IF NOT EXISTS delivery_alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  delivery_id INTEGER NOT NULL REFERENCES delivery_outbox(id) ON DELETE CASCADE,
  recovery_generation INTEGER NOT NULL,
  reason_code TEXT NOT NULL,
  attempts INTEGER NOT NULL,
  notification_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (notification_status IN ('pending', 'sending', 'sent', 'failed', 'unknown')),
  notification_attempts INTEGER NOT NULL DEFAULT 0,
  claim_fence TEXT,
  next_notification_at TEXT,
  last_notification_error TEXT,
  notified_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (delivery_id, recovery_generation)
);
CREATE INDEX IF NOT EXISTS idx_delivery_alerts_status
  ON delivery_alerts (notification_status, id);
CREATE INDEX IF NOT EXISTS idx_delivery_alerts_delivery
  ON delivery_alerts (delivery_id, recovery_generation);

CREATE TABLE IF NOT EXISTS delivery_recovery_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  delivery_id INTEGER NOT NULL REFERENCES delivery_outbox(id) ON DELETE CASCADE,
  recovery_request_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('requeue')),
  actor_participant_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  previous_status TEXT NOT NULL,
  previous_terminal_reason TEXT,
  previous_attempts INTEGER NOT NULL,
  recovery_generation INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (recovery_request_id)
);
CREATE INDEX IF NOT EXISTS idx_delivery_recovery_audit_delivery
  ON delivery_recovery_audit (delivery_id, id);

-- Preserve the unknown outcome already recorded by the runner's
-- fail accounting. Historical backlog rows stay terminal history
-- and receive no alert or requeue path.
UPDATE delivery_outbox
   SET execution_unknown = 1
 WHERE last_error LIKE 'execution_unknown%'
    OR last_error = 'delivered_unconfirmed'
    OR terminal_reason = 'delivered_unconfirmed_attempts_exhausted';
