-- Legacy payloads cannot be reconstructed exactly (trimmed text, unordered files).
-- Leave hashes null: retries under these legacy keys conflict safely.
ALTER TABLE messages ADD COLUMN client_msg_hash TEXT;
ALTER TABLE messages ADD COLUMN write_nonce TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_nonce ON messages(write_nonce);
ALTER TABLE attachments ADD COLUMN upload_state TEXT NOT NULL DEFAULT 'ready' CHECK (upload_state IN ('pending','ready','deleting'));
