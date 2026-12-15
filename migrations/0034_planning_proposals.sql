-- Planning proposals (Task Pool step 1, lobby #270): a proposal is a
-- planning record only. It carries no assignee, claim, manifest or
-- approval, and no code path converts it into an executable task;
-- that conversion stays a separate, separately approved step.
-- Numbering: 0030-0033 stay reserved for the PR #22 port units, so
-- this migration takes 0034 instead of colliding with that plan.
CREATE TABLE IF NOT EXISTS planning_proposals (
  id                TEXT PRIMARY KEY,
  title             TEXT NOT NULL,
  body              TEXT NOT NULL,
  project_id        TEXT,
  proposed_by       TEXT NOT NULL REFERENCES participants(id),
  status            TEXT NOT NULL DEFAULT 'proposed'
                    CHECK (status IN ('proposed', 'withdrawn')),
  client_request_id TEXT,
  created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (proposed_by, client_request_id)
);
CREATE INDEX IF NOT EXISTS idx_planning_proposals_status
  ON planning_proposals (status, created_at);
CREATE INDEX IF NOT EXISTS idx_planning_proposals_proposer
  ON planning_proposals (proposed_by, created_at);
