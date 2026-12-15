-- 0023: multi-agent OAuth bindings (authoritative revocation record).
-- Identity is the participant row; provider is metadata only.
-- participant_token_hash snapshots the participant identity epoch at
-- grant time: re-registering the same participant id rotates the
-- token hash, so a revoked binding can never revive for a new row.
CREATE TABLE IF NOT EXISTS oauth_bindings (
  id TEXT PRIMARY KEY,
  participant_id TEXT NOT NULL REFERENCES participants(id),
  client_id TEXT NOT NULL,
  subject TEXT NOT NULL,
  provider TEXT NOT NULL, -- admin-entered display label, NOT verified identity
  client_name TEXT, -- verified OAuth client name at grant time
  scopes TEXT NOT NULL DEFAULT 'mcp:read mcp:write',
  participant_token_hash TEXT NOT NULL,
  granted_by TEXT NOT NULL REFERENCES participants(id),
  granted_at TEXT NOT NULL DEFAULT (datetime('now')),
  revoked_at TEXT,
  revoked_by TEXT REFERENCES participants(id)
);
CREATE INDEX IF NOT EXISTS idx_oauth_bindings_participant
  ON oauth_bindings(participant_id, client_id, revoked_at);
