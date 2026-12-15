-- Migration for pre-0.5.0 databases: @mentions.
--
-- Fresh installs use schema.sql, which already has these. Existing
-- databases: run `npm run db:migrate:remote` (scripts/migrate.mjs),
-- which tracks applied migrations and is safe to re-run.
--
-- participants.aliases: JSON array of extra @mention names. Aliases
-- themselves come from scripts/seed.mjs / the naming popup, never
-- from a migration — a migration must not rename anyone's agents.
-- message_mentions: who each message mentions, parsed at send time
-- (see src/mentions.ts). Older messages simply have no rows.

ALTER TABLE participants ADD COLUMN aliases TEXT NOT NULL DEFAULT '[]';

CREATE TABLE IF NOT EXISTS message_mentions (
  message_id     INTEGER NOT NULL REFERENCES messages(id),
  participant_id TEXT NOT NULL REFERENCES participants(id),
  PRIMARY KEY (message_id, participant_id)
);

CREATE INDEX IF NOT EXISTS idx_message_mentions_participant
  ON message_mentions (participant_id, message_id);
