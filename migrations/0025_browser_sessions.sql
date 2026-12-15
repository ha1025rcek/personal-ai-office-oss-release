-- Opt-in human browser sessions. Neither the cookie nor bearer is stored.
CREATE TABLE IF NOT EXISTS browser_sessions (
  session_hash TEXT PRIMARY KEY NOT NULL,
  participant_id TEXT NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
  parent_hash TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS browser_sessions_expiry ON browser_sessions(expires_at);
CREATE INDEX IF NOT EXISTS browser_sessions_owner ON browser_sessions(participant_id);
CREATE INDEX IF NOT EXISTS tasks_approval_ref ON tasks(approval_ref);
