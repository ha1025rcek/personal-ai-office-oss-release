-- Delivery ACK safety (#26): every claim gets a fresh attempt fence,
-- ACKs must carry execution evidence, delivered-but-unconfirmed rows
-- recover instead of stalling, and the pre-existing backlog is never
-- bulk-replayed when the dispatcher is eventually enabled.
ALTER TABLE delivery_outbox ADD COLUMN attempt_fence TEXT;
ALTER TABLE delivery_outbox ADD COLUMN attempt_started_at TEXT;
ALTER TABLE delivery_outbox ADD COLUMN ack_deadline_at TEXT;
ALTER TABLE delivery_outbox ADD COLUMN execution_evidence TEXT;
ALTER TABLE delivery_outbox ADD COLUMN acked_attempt_fence TEXT;
ALTER TABLE delivery_outbox ADD COLUMN terminal_reason TEXT;
ALTER TABLE delivery_outbox ADD COLUMN replay_eligible INTEGER NOT NULL DEFAULT 1;
CREATE INDEX IF NOT EXISTS idx_delivery_outbox_ack_deadline
  ON delivery_outbox (status, ack_deadline_at);

-- Rows that already exist when this migration lands accumulated while
-- the dispatcher was off (or under the unfenced ACK rules). They stay
-- visible as history but must not be replayed in bulk at activation:
-- /sync polling already delivered their content to participants.
UPDATE delivery_outbox SET replay_eligible = 0;
UPDATE delivery_outbox
   SET status = 'dead', lease_owner = NULL, lease_expires_at = NULL,
       attempt_fence = NULL, ack_deadline_at = NULL,
       terminal_reason = 'historical_backlog_not_replayed',
       last_error = 'historical_backlog_not_replayed',
       updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
 WHERE status IN ('pending', 'leased', 'delivered');
