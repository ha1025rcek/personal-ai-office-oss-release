-- Claim recovery and explicit lease terminal states (#18).
-- claim_request_id lets a runner replay a claim whose response was
-- lost and recover the same fence instead of stalling. terminal_reason
-- records why a task reached the blocked terminal state (task_expired,
-- lease_expired_retries_exhausted, lease_expired_side_effects) so a
-- stalled claim is never silently indistinguishable from live work.
ALTER TABLE tasks ADD COLUMN claim_request_id TEXT;
ALTER TABLE tasks ADD COLUMN terminal_reason TEXT;
CREATE INDEX IF NOT EXISTS idx_tasks_claim_recovery ON tasks(status, lease_expires_at);
