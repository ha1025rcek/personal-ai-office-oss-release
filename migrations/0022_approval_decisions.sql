-- Only authenticated Office decisions can authorize execution.
ALTER TABLE approvals ADD COLUMN decided_by TEXT REFERENCES participants(id);
CREATE INDEX IF NOT EXISTS idx_approvals_retention ON approvals(decided_at);
CREATE INDEX IF NOT EXISTS idx_messages_retention ON messages(room_id, created_at);
-- Durable retry queue across D1 / KV failures. Never contains file contents.
CREATE TABLE IF NOT EXISTS pending_file_deletes (id TEXT PRIMARY KEY);
ALTER TABLE messages ADD COLUMN redacted_at TEXT;
CREATE TABLE IF NOT EXISTS task_sessions (
  participant_id TEXT PRIMARY KEY REFERENCES participants(id),
  session_hash TEXT NOT NULL UNIQUE,
  mapping_id TEXT NOT NULL REFERENCES agent_mappings(mapping_id) ON DELETE CASCADE,
  parent_hash TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
