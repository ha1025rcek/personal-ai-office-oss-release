-- No implicit identity grants. Each assignment captures a fresh mapping id.
-- Legacy rows remain available to human admins for inspection/cancellation.
CREATE TABLE IF NOT EXISTS agent_mappings (
  participant_id TEXT PRIMARY KEY REFERENCES participants(id),
  agent_id TEXT NOT NULL UNIQUE,
  mapping_id TEXT NOT NULL UNIQUE,
  registry_revision INTEGER NOT NULL CHECK (registry_revision > 0),
  approved_by TEXT NOT NULL REFERENCES participants(id),
  approved_at TEXT NOT NULL DEFAULT (datetime('now'))
);

ALTER TABLE approvals ADD COLUMN mapping_id TEXT;
ALTER TABLE tasks ADD COLUMN mapping_id TEXT;
ALTER TABLE tasks ADD COLUMN manifest_json TEXT;
ALTER TABLE tasks ADD COLUMN receipt_json TEXT;
ALTER TABLE tasks ADD COLUMN expires_at TEXT;
ALTER TABLE tasks ADD COLUMN claimed_at TEXT;
ALTER TABLE tasks ADD COLUMN max_retries INTEGER NOT NULL DEFAULT 0 CHECK (max_retries BETWEEN 0 AND 10);
ALTER TABLE tasks ADD COLUMN published_at TEXT;
ALTER TABLE tasks ADD COLUMN published_by TEXT REFERENCES participants(id);

CREATE INDEX IF NOT EXISTS idx_tasks_mapping ON tasks(mapping_id, created_at);
