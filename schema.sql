-- duet-room schema (Cloudflare D1 / SQLite)
--
-- Design notes:
--   * messages.id is a monotonically increasing integer and doubles as the
--     read cursor: clients pass `since = <last id seen>` and get everything
--     after it. No timestamps needed for correctness.
--   * Participants authenticate with a bearer token. Only the SHA-256 hash
--     of the token is stored, so a database leak does not leak usable tokens.
--   * room_members exists from day one even though v0.1 puts everyone in
--     every room; it is where per-room ACLs will live later.

CREATE TABLE IF NOT EXISTS participants (
  id           TEXT PRIMARY KEY,          -- slug, e.g. 'user', 'duet', 'muse'
  display_name TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('human', 'agent')),
  is_admin     INTEGER NOT NULL DEFAULT 0, -- 1 = can invite/remove participants
  aliases      TEXT NOT NULL DEFAULT '[]', -- JSON array of @mention aliases
  suggested_name TEXT,                   -- MCP clientInfo name suggestion (admin confirms)
  token_hash   TEXT NOT NULL UNIQUE,      -- hex SHA-256 of the bearer token
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  deleted_at   TEXT                        -- tombstone: removed, messages kept
);

CREATE TABLE IF NOT EXISTS rooms (
  id                TEXT PRIMARY KEY,     -- slug, e.g. 'lobby'
  name              TEXT NOT NULL,
  pinned_message_id INTEGER REFERENCES messages(id), -- 공지 (one per room)
  created_at        TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS room_members (
  room_id              TEXT NOT NULL REFERENCES rooms(id),
  participant_id       TEXT NOT NULL REFERENCES participants(id),
  last_read_message_id INTEGER NOT NULL DEFAULT 0, -- read receipts
  PRIMARY KEY (room_id, participant_id)
);

CREATE TABLE IF NOT EXISTS messages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,  -- also the read cursor
  room_id    TEXT NOT NULL REFERENCES rooms(id),
  author_id  TEXT NOT NULL REFERENCES participants(id),
  body       TEXT NOT NULL,
  reply_to   INTEGER REFERENCES messages(id), -- quoted message, if any
  client_msg_hash TEXT,
  write_nonce TEXT,
  client_msg_id TEXT,                     -- idempotency key (per author)
  redacted_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_nonce ON messages(write_nonce);
CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_client_msg
  ON messages (author_id, client_msg_id)
  WHERE client_msg_id IS NOT NULL;

-- One reaction per participant per message; re-reacting changes the emoji.
CREATE TABLE IF NOT EXISTS reactions (
  message_id     INTEGER NOT NULL REFERENCES messages(id),
  participant_id TEXT NOT NULL REFERENCES participants(id),
  emoji          TEXT NOT NULL,
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (message_id, participant_id)
);

CREATE INDEX IF NOT EXISTS idx_reactions_message ON reactions (message_id);

-- Who each message @mentions (parsed at send time from id, display
-- name, and aliases; see src/mentions.ts).
CREATE TABLE IF NOT EXISTS message_mentions (
  message_id     INTEGER NOT NULL REFERENCES messages(id),
  participant_id TEXT NOT NULL REFERENCES participants(id),
  PRIMARY KEY (message_id, participant_id)
);

CREATE INDEX IF NOT EXISTS idx_message_mentions_participant
  ON message_mentions (participant_id, message_id);

CREATE INDEX IF NOT EXISTS idx_messages_room_id ON messages (room_id, id);

-- File attachments: bytes in Workers KV (binding FILES, key = id);
-- message_id is NULL between upload and the message that sends it.
CREATE TABLE IF NOT EXISTS attachments (
  upload_state TEXT NOT NULL DEFAULT 'ready' CHECK (upload_state IN ('pending','ready','deleting')),
  id           TEXT PRIMARY KEY,          -- uuid, also the KV key
  room_id      TEXT NOT NULL REFERENCES rooms(id),
  uploader_id  TEXT NOT NULL REFERENCES participants(id),
  message_id   INTEGER REFERENCES messages(id),
  name         TEXT NOT NULL,             -- sanitized filename
  content_type TEXT NOT NULL,             -- canonical, from extension allowlist
  size         INTEGER NOT NULL,          -- bytes, max 10MB on upload
  created_at   TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_attachments_message
  ON attachments (message_id);

-- Telegram approval flow (v0.8.0): an agent creates a pending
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
  decided_by          TEXT REFERENCES participants(id),
  mapping_id          TEXT,
  telegram_message_id INTEGER,           -- button message, edited on decision
  created_at          TEXT NOT NULL DEFAULT (datetime('now')),
  decided_at          TEXT
);

CREATE INDEX IF NOT EXISTS idx_approvals_status
  ON approvals (status, created_at);

-- Applied-migration ledger for scripts/migrate.mjs (idempotent runner).
CREATE TABLE IF NOT EXISTS schema_migrations (
  id         TEXT PRIMARY KEY, -- migration filename, e.g. '0001_participant_admin.sql'
  applied_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- No implicit identity grants. Each assignment captures a fresh mapping id.
-- Legacy rows remain available to human admins for inspection/cancellation.
CREATE TABLE IF NOT EXISTS agent_mappings (
  participant_id TEXT PRIMARY KEY REFERENCES participants(id),
  agent_id TEXT NOT NULL UNIQUE,
  mapping_id TEXT NOT NULL UNIQUE,
  registry_revision INTEGER NOT NULL CHECK (registry_revision > 0),
  approved_by TEXT NOT NULL REFERENCES participants(id),
  approved_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Local task snapshots bind execution to an authenticated human decision.
CREATE TABLE IF NOT EXISTS tasks (
  task_id           TEXT NOT NULL,
  task_revision     INTEGER NOT NULL,
  project_id        TEXT,
  assigned_agent_id TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending','claimed','completed',
                                      'failed','cancelled','blocked')),
  claim_id          TEXT,
  claimed_by        TEXT,
  lease_expires_at  TEXT,
  retry_count       INTEGER NOT NULL DEFAULT 0,
  manifest_hash     TEXT,
  manifest_ref      TEXT,
  receipt_ref       TEXT,
  approval_ref      TEXT,
  side_effects      INTEGER NOT NULL DEFAULT 0 CHECK (side_effects IN (0,1)),
  created_at        TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at        TEXT NOT NULL DEFAULT (datetime('now')),
  mapping_id TEXT,
  manifest_json TEXT,
  receipt_json TEXT,
  expires_at TEXT,
  claimed_at TEXT,
  max_retries INTEGER NOT NULL DEFAULT 0 CHECK (max_retries BETWEEN 0 AND 10),
  published_at TEXT,
  published_by TEXT REFERENCES participants(id),
  claim_request_id TEXT,
  terminal_reason TEXT,
  PRIMARY KEY (task_id, task_revision)
);

CREATE INDEX IF NOT EXISTS idx_tasks_mapping ON tasks(mapping_id, created_at);
CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks (status, assigned_agent_id);
CREATE INDEX IF NOT EXISTS idx_tasks_claim_recovery ON tasks(status, lease_expires_at);

-- Emergency-stop / feature flags, toggled by admin only.
CREATE TABLE IF NOT EXISTS system_flags (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

INSERT OR IGNORE INTO system_flags (key, value) VALUES
  ('agent_writes_enabled', '1'),
  ('new_assignments_enabled', '1'),
  ('claim_renewal_enabled', '1'),
  ('retry_enabled', '1'),
  ('auto_publish_enabled', '0'),
  ('dispatcher_enabled', '0'),
  ('pool_claims_enabled', '0');
CREATE INDEX IF NOT EXISTS idx_approvals_retention ON approvals(decided_at);
CREATE INDEX IF NOT EXISTS idx_messages_retention ON messages(room_id, created_at);
-- Durable retry queue across D1 / KV failures. Never contains file contents.
CREATE TABLE IF NOT EXISTS pending_file_deletes (id TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS task_sessions (
  participant_id TEXT PRIMARY KEY REFERENCES participants(id),
  session_hash TEXT NOT NULL UNIQUE,
  mapping_id TEXT NOT NULL REFERENCES agent_mappings(mapping_id) ON DELETE CASCADE,
  parent_hash TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

-- Multi-agent OAuth bindings: DB-authoritative grant/revoke record.
-- participant_token_hash is the identity-epoch snapshot at grant time.
CREATE TABLE IF NOT EXISTS oauth_bindings (
  id TEXT PRIMARY KEY,
  participant_id TEXT NOT NULL REFERENCES participants(id),
  client_id TEXT NOT NULL,
  subject TEXT NOT NULL,
  provider TEXT NOT NULL, -- admin-entered display label, NOT verified identity
  client_name TEXT, -- verified OAuth client name at grant time
  scopes TEXT NOT NULL DEFAULT 'mcp:read mcp:write',
  participant_token_hash TEXT NOT NULL,
  granted_by TEXT NOT NULL REFERENCES participants(id),
  granted_at TEXT NOT NULL DEFAULT (datetime('now')),
  revoked_at TEXT,
  revoked_by TEXT REFERENCES participants(id)
);
CREATE INDEX IF NOT EXISTS idx_oauth_bindings_participant
  ON oauth_bindings(participant_id, client_id, revoked_at);

-- Opt-in human browser sessions. Neither the cookie nor bearer is stored.
CREATE TABLE IF NOT EXISTS browser_sessions (
  session_hash TEXT PRIMARY KEY NOT NULL,
  participant_id TEXT NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
  parent_hash TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS browser_sessions_expiry ON browser_sessions(expires_at);
CREATE INDEX IF NOT EXISTS browser_sessions_owner ON browser_sessions(participant_id);
CREATE INDEX IF NOT EXISTS tasks_approval_ref ON tasks(approval_ref);
-- Durable delivery outbox for mention, reply and task-assignment
-- notifications (migration 0026). Delivery stays off until an admin
-- enables dispatcher_enabled; polling /sync remains the fallback.
CREATE TABLE IF NOT EXISTS delivery_outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_type TEXT NOT NULL CHECK (event_type IN ('mention', 'reply', 'task_assigned')),
  room_id TEXT,
  source_message_id INTEGER REFERENCES messages(id) ON DELETE CASCADE,
  task_id TEXT,
  task_revision INTEGER,
  recipient_participant_id TEXT NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
  idempotency_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'leased', 'delivered', 'acked', 'dead')),
  lease_owner TEXT,
  lease_expires_at TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_error TEXT,
  delivered_at TEXT,
  acked_at TEXT,
  attempt_fence TEXT,
  attempt_started_at TEXT,
  ack_deadline_at TEXT,
  execution_evidence TEXT,
  acked_attempt_fence TEXT,
  terminal_reason TEXT,
  replay_eligible INTEGER NOT NULL DEFAULT 1,
  recovery_generation INTEGER NOT NULL DEFAULT 0,
  requeue_count INTEGER NOT NULL DEFAULT 0,
  execution_unknown INTEGER NOT NULL DEFAULT 0,
  last_requeued_at TEXT,
  last_requeued_by TEXT,
  last_requeue_reason TEXT,
  last_recovery_request_id TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_delivery_outbox_claim
  ON delivery_outbox (status, next_attempt_at, id);
CREATE INDEX IF NOT EXISTS idx_delivery_outbox_recipient
  ON delivery_outbox (recipient_participant_id, status, id);
CREATE INDEX IF NOT EXISTS idx_delivery_outbox_lease
  ON delivery_outbox (status, lease_expires_at);
CREATE INDEX IF NOT EXISTS idx_delivery_outbox_ack_deadline
  ON delivery_outbox (status, ack_deadline_at);
-- Minimal-metadata dead-letter alerts and reviewed-recovery audit
-- (migration 0029). Alert rows carry ids, reason codes and counts
-- only; message bodies and task payloads never enter them.
CREATE TABLE IF NOT EXISTS delivery_alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  delivery_id INTEGER NOT NULL REFERENCES delivery_outbox(id) ON DELETE CASCADE,
  recovery_generation INTEGER NOT NULL,
  reason_code TEXT NOT NULL,
  attempts INTEGER NOT NULL,
  notification_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (notification_status IN ('pending', 'sending', 'sent', 'failed', 'unknown')),
  notification_attempts INTEGER NOT NULL DEFAULT 0,
  claim_fence TEXT,
  next_notification_at TEXT,
  last_notification_error TEXT,
  notified_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (delivery_id, recovery_generation)
);
CREATE INDEX IF NOT EXISTS idx_delivery_alerts_status
  ON delivery_alerts (notification_status, id);
CREATE INDEX IF NOT EXISTS idx_delivery_alerts_delivery
  ON delivery_alerts (delivery_id, recovery_generation);
CREATE TABLE IF NOT EXISTS delivery_recovery_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  delivery_id INTEGER NOT NULL REFERENCES delivery_outbox(id) ON DELETE CASCADE,
  recovery_request_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('requeue')),
  actor_participant_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  previous_status TEXT NOT NULL,
  previous_terminal_reason TEXT,
  previous_attempts INTEGER NOT NULL,
  recovery_generation INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (recovery_request_id)
);
CREATE INDEX IF NOT EXISTS idx_delivery_recovery_audit_delivery
  ON delivery_recovery_audit (delivery_id, id);

-- Planning proposals (migration 0034): authority-free planning
-- records. No assignee/claim/manifest/approval columns by design.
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

-- Task Pool step 3 (migration 0035): the pull pool, its server-side
-- executor facts, per-work authorization and proxy delegations.
-- pool_claims_enabled defaults to 0 in system_flags above.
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
  quota_snapshot_refs       TEXT CHECK (quota_snapshot_refs IS NULL OR json_valid(quota_snapshot_refs)),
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

-- Multi-window quota wiring (#389): the server policy states which
-- windows bind each provider and how fresh a snapshot must be; the
-- snapshot table holds one server-recorded observation per shared
-- quota group and window. A claim needs every required window fresh
-- and ok (AND); a missing policy, missing window, exhausted, unknown,
-- unsupported or stale snapshot all refuse the claim (fail-closed).
-- `pool_executors.quota_headroom` stays as the operator kill switch.
CREATE TABLE IF NOT EXISTS pool_quota_policies (
  provider         TEXT PRIMARY KEY,
  required_windows TEXT NOT NULL CHECK (json_valid(required_windows)
                                        AND json_array_length(required_windows) > 0),
  ttl_seconds      INTEGER NOT NULL CHECK (ttl_seconds > 0),
  updated_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS pool_quota_snapshots (
  quota_group_id     TEXT NOT NULL,
  window             TEXT NOT NULL CHECK (window IN ('5h','daily','weekly','monthly')),
  status             TEXT NOT NULL CHECK (status IN ('ok','exhausted','unknown','unsupported')),
  remaining_fraction REAL CHECK (remaining_fraction IS NULL
                                 OR (remaining_fraction >= 0 AND remaining_fraction <= 1)),
  reset_at           TEXT,
  observed_at        TEXT NOT NULL,
  snapshot_id        TEXT NOT NULL,
  source             TEXT NOT NULL CHECK (source IN ('official_cli','official_ui','user_capture','self_report')),
  updated_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (quota_group_id, window)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_pool_quota_snapshot_id
  ON pool_quota_snapshots(snapshot_id);

-- Fail-closed default: pool execution stays off until an operator
-- toggles it, exactly like dispatcher_enabled.
INSERT OR IGNORE INTO system_flags (key, value) VALUES ('pool_claims_enabled', '0');
