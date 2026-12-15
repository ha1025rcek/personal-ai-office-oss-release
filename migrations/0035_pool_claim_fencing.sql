-- Task Pool step 3 (lobby #353 / #355): the pool itself — atomic eligible
-- claim, monotonic fencing and actualExecutor separation.
--
-- The pool is deliberately separate from the approved assigned-task path
-- (`tasks`, manifest v1): a pool item is not assigned to an agent, it is
-- offered, and one atomic `UPDATE ... WHERE ... RETURNING` decides the
-- single winner. Nothing here changes `tasks`, approvals or the
-- dispatcher, and no code reads these tables unless the operator turns
-- `pool_claims_enabled` on (it starts at 0, so every pool execution
-- route fails closed until then).
--
-- `fence_generation` is monotonic per work revision; `claim_id` is the
-- active fence token. Every later heartbeat, completion, release or
-- resolve must present both, and a mismatch is a stale fence (409).
--
-- `claimed_by` records the caller/proxy while `actual_executor_id`,
-- `account_pool` and `quota_group_id` record who really runs the work,
-- so reviewer exclusion can be decided on the executor identity and its
-- shared account pool rather than on the caller alone.
CREATE TABLE IF NOT EXISTS pool_tasks (
  work_key                  TEXT NOT NULL,
  revision                  INTEGER NOT NULL CHECK (revision > 0),
  status                    TEXT NOT NULL DEFAULT 'pending'
                            CHECK (status IN ('pending','claimed','completed',
                                              'failed','cancelled','blocked')),
  assignment_mode           TEXT NOT NULL DEFAULT 'open'
                            CHECK (assignment_mode IN ('open','preferred','assigned')),
  assigned_participant_id   TEXT,
  preferred_until           TEXT,
  preferred_participant_ids TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(preferred_participant_ids)),
  eligible_roles            TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(eligible_roles)),
  required_capabilities     TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(required_capabilities)),
  required_actions          TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(required_actions)),
  author_id                 TEXT,
  excluded_participant_ids  TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(excluded_participant_ids)),
  excluded_actual_executors TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(excluded_actual_executors)),
  excluded_account_pools    TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(excluded_account_pools)),
  excluded_quota_groups     TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(excluded_quota_groups)),
  max_concurrent_claims     INTEGER
                            CHECK (max_concurrent_claims IS NULL OR max_concurrent_claims > 0),
  max_retries               INTEGER NOT NULL DEFAULT 0 CHECK (max_retries BETWEEN 0 AND 10),
  retry_count               INTEGER NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
  -- What this work is allowed to do. Anything but 'none' means effects
  -- may exist, so an interrupted claim can never be re-pooled silently.
  side_effects              TEXT NOT NULL DEFAULT 'none'
                            CHECK (side_effects IN ('none','declared')),
  claim_id                  TEXT,
  fence_generation          INTEGER NOT NULL DEFAULT 0 CHECK (fence_generation >= 0),
  claimed_by                TEXT,
  actual_executor_id        TEXT,
  account_pool              TEXT,
  quota_group_id            TEXT,
  executor_provider         TEXT,
  executor_model            TEXT,
  proxy_claim               INTEGER NOT NULL DEFAULT 0 CHECK (proxy_claim IN (0,1)),
  delegation_ref            TEXT,
  claim_request_id          TEXT,
  claimed_at                TEXT,
  lease_expires_at          TEXT,
  expires_at                TEXT,
  terminal_reason           TEXT,
  created_at                TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at                TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (work_key, revision)
);
CREATE INDEX IF NOT EXISTS idx_pool_tasks_pool ON pool_tasks(status, lease_expires_at);
CREATE INDEX IF NOT EXISTS idx_pool_tasks_executor ON pool_tasks(actual_executor_id, status);
CREATE INDEX IF NOT EXISTS idx_pool_tasks_claimer ON pool_tasks(claimed_by, status);
CREATE UNIQUE INDEX IF NOT EXISTS idx_pool_tasks_claim_id
  ON pool_tasks(claim_id) WHERE claim_id IS NOT NULL;

-- Server-side, verified candidate facts. A claim request never supplies
-- these: the request only names which executor it wants, and the claim
-- predicate reads availability, quota headroom, capabilities, approval
-- profiles and caps from this table at write time. An unregistered
-- executor therefore has no headroom and cannot claim (fail-closed).
CREATE TABLE IF NOT EXISTS pool_executors (
  actual_executor_id    TEXT PRIMARY KEY,
  participant_id        TEXT NOT NULL REFERENCES participants(id),
  provider              TEXT NOT NULL,
  model                 TEXT,
  account_pool          TEXT NOT NULL,
  quota_group_id        TEXT NOT NULL,
  roles                 TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(roles)),
  capabilities          TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(capabilities)),
  -- action key -> autonomous | card_required | unverified | unavailable.
  -- Only `autonomous` can take an unattended pool claim.
  approval_profiles     TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(approval_profiles)),
  available             INTEGER NOT NULL DEFAULT 1 CHECK (available IN (0,1)),
  quota_headroom        INTEGER NOT NULL DEFAULT 0 CHECK (quota_headroom IN (0,1)),
  max_concurrent_claims INTEGER
                        CHECK (max_concurrent_claims IS NULL OR max_concurrent_claims > 0),
  registry_revision     INTEGER NOT NULL CHECK (registry_revision > 0),
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_pool_executors_participant ON pool_executors(participant_id);
CREATE INDEX IF NOT EXISTS idx_pool_executors_pool ON pool_executors(account_pool, quota_group_id);

-- Explicit server-side authority for one participant on one work key.
-- A missing or revoked row is `not_authorized`; nothing in a claim
-- request can create this row.
CREATE TABLE IF NOT EXISTS pool_authorizations (
  work_key       TEXT NOT NULL,
  participant_id TEXT NOT NULL REFERENCES participants(id),
  authorized     INTEGER NOT NULL CHECK (authorized IN (0,1)),
  policy_ref     TEXT NOT NULL,
  granted_by     TEXT NOT NULL REFERENCES participants(id),
  revoked_at     TEXT,
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (work_key, participant_id)
);

-- Proxy delegation: a participant may claim on behalf of an executor it
-- does not own only while a human admin's `delegation` approval is
-- approved and this row is live. Revocation or expiry is checked again
-- inside the claim predicate, not just when the row was created.
CREATE TABLE IF NOT EXISTS pool_delegations (
  id                   TEXT PRIMARY KEY,
  proxy_participant_id TEXT NOT NULL REFERENCES participants(id),
  actual_executor_id   TEXT NOT NULL REFERENCES pool_executors(actual_executor_id),
  work_key             TEXT,
  approval_ref         TEXT NOT NULL REFERENCES approvals(id),
  granted_by           TEXT NOT NULL REFERENCES participants(id),
  expires_at           TEXT NOT NULL,
  revoked_at           TEXT,
  created_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_pool_delegations_proxy
  ON pool_delegations(proxy_participant_id, actual_executor_id);
CREATE INDEX IF NOT EXISTS idx_pool_delegations_approval ON pool_delegations(approval_ref);

-- Fail-closed default: pool execution stays off until an operator
-- toggles it, exactly like dispatcher_enabled.
INSERT OR IGNORE INTO system_flags (key, value) VALUES ('pool_claims_enabled', '0');
