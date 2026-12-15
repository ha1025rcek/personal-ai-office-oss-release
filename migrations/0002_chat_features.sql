-- Migration for pre-0.4.0 databases: KakaoTalk-style chat features.
--
-- Fresh installs use schema.sql, which already has these; run this file
-- once against an existing database created from the older schema.sql:
--
--   npx wrangler d1 execute duet-room --remote \
--     --file=migrations/0002_chat_features.sql
--
-- Adds: reply/quote (messages.reply_to), pinned notice
-- (rooms.pinned_message_id), read receipts
-- (room_members.last_read_message_id), and message reactions.
-- Hashtags are parsed from message text; no table needed.

ALTER TABLE messages ADD COLUMN reply_to INTEGER REFERENCES messages(id);
ALTER TABLE rooms ADD COLUMN pinned_message_id INTEGER REFERENCES messages(id);
ALTER TABLE room_members ADD COLUMN last_read_message_id INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS reactions (
  message_id     INTEGER NOT NULL REFERENCES messages(id),
  participant_id TEXT NOT NULL REFERENCES participants(id),
  emoji          TEXT NOT NULL,
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (message_id, participant_id)
);

CREATE INDEX IF NOT EXISTS idx_reactions_message ON reactions (message_id);
