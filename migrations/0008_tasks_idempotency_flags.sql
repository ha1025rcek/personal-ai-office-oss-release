-- 0008: message idempotency, task assignment, emergency-stop flags.
-- Dev-only change (Personal AI Office phase 3); NOT applied to production.

ALTER TABLE messages ADD COLUMN client_msg_id TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_client_msg
  ON messages (author_id, client_msg_id)
  WHERE client_msg_id IS NOT NULL;

-- Task assignment state. The external task manifest stays
-- the source of truth for what was authorized; this table only tracks
-- claim/lease/receipt state and references the manifest by hash/ref.
-- approval_ref must resolve to a real user instruction; a manifest file
-- or another AI's message is never approval by itself.
CREATE TABLE IF NOT EXISTS tasks (
  task_id           TEXT NOT NULL,
  task_revision     INTEGER NOT NULL,
  project_id        TEXT,
  assigned_agent_id TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending','claimed','completed',
                                      'failed','cancelled','blocked')),
  claim_id          TEXT,
  claimed_by        TEXT,
  lease_expires_at  TEXT,
  retry_count       INTEGER NOT NULL DEFAULT 0,
  manifest_hash     TEXT,
  manifest_ref      TEXT,
  receipt_ref       TEXT,
  approval_ref      TEXT,
  side_effects      INTEGER NOT NULL DEFAULT 0 CHECK (side_effects IN (0,1)),
  created_at        TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at        TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (task_id, task_revision)
);

CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks (status, assigned_agent_id);

-- Emergency-stop / feature flags, toggled by admin only.
CREATE TABLE IF NOT EXISTS system_flags (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

INSERT OR IGNORE INTO system_flags (key, value) VALUES
  ('agent_writes_enabled', '1'),
  ('new_assignments_enabled', '1'),
  ('claim_renewal_enabled', '1'),
  ('retry_enabled', '1'),
  ('auto_publish_enabled', '0');
