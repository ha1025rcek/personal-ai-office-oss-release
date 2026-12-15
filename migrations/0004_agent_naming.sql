-- 0004: intentionally a no-op.
--
-- This slot originally renamed one specific deployment's agent.
-- Agent names are per-deployment configuration (scripts/seed.mjs and
-- the web naming popup), so no migration may set them. The file is
-- kept so migration numbering stays stable for existing databases;
-- scripts/migrate.mjs records it as applied and moves on.

SELECT 1;
