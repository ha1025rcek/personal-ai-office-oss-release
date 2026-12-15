-- Migration for pre-0.3.0 databases: participant management.
--
-- Fresh installs use schema.sql, which already has these columns; run
-- this file once against an existing database created from the older
-- schema.sql:
--
--   npx wrangler d1 execute duet-room --remote \
--     --file=migrations/0001_participant_admin.sql
--
-- is_admin: only admins may invite/remove participants. The seeded
-- `user` participant (the room owner) becomes admin.
-- deleted_at: removal is a soft delete; the row stays as a tombstone
-- so past messages keep their author name.

ALTER TABLE participants ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0;
ALTER TABLE participants ADD COLUMN deleted_at TEXT;

UPDATE participants SET is_admin = 1 WHERE id = 'user';
