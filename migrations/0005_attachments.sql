-- v0.7: file attachments. Bytes live in Workers KV (binding FILES,
-- key = attachment id); this table is the metadata + ACL record.
-- message_id is NULL between upload and the message that sends it.

CREATE TABLE IF NOT EXISTS attachments (
  id           TEXT PRIMARY KEY,          -- uuid, also the KV key
  room_id      TEXT NOT NULL REFERENCES rooms(id),
  uploader_id  TEXT NOT NULL REFERENCES participants(id),
  message_id   INTEGER REFERENCES messages(id), -- NULL until sent
  name         TEXT NOT NULL,             -- sanitized filename
  content_type TEXT NOT NULL,             -- canonical, from extension allowlist
  size         INTEGER NOT NULL,          -- bytes, max 10MB enforced on upload
  created_at   TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_attachments_message
  ON attachments (message_id);
