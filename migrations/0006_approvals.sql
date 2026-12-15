-- 0006 (v0.8.0): Telegram approval flow. An agent creates a pending
-- approval, the human taps 승인/재검토/거절 in Telegram, and the
-- decision lands here for the agent to poll (src/approvals.ts).
CREATE TABLE IF NOT EXISTS approvals (
  id                  TEXT PRIMARY KEY,  -- uuid, also in callback_data
  kind                TEXT NOT NULL DEFAULT 'general', -- e.g. 'threads-reply'
  title               TEXT NOT NULL,
  body                TEXT NOT NULL,     -- what the human reads in Telegram
  payload             TEXT NOT NULL DEFAULT 'null', -- JSON for the agent
  status              TEXT NOT NULL DEFAULT 'pending'
                      CHECK (status IN ('pending', 'approved', 'rejected', 'review')),
  requested_by        TEXT NOT NULL REFERENCES participants(id),
  telegram_message_id INTEGER,           -- button message, edited on decision
  created_at          TEXT NOT NULL DEFAULT (datetime('now')),
  decided_at          TEXT
);

CREATE INDEX IF NOT EXISTS idx_approvals_status
  ON approvals (status, created_at);
