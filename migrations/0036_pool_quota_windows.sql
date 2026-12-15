-- Multi-window quota wiring (lobby #389, based on PR #44 head): the
-- claim predicate consults per-window quota snapshots instead of the
-- single `quota_headroom` verdict alone. Server policy decides which
-- windows bind each provider and the freshness TTL; one snapshot row
-- per shared quota group and window; every required window must be
-- fresh and ok (AND) or the claim is refused. `quota_headroom` stays
-- as the operator kill switch. The claim records the window snapshots
-- it relied on in `quota_snapshot_refs` for audit. No pool activation:
-- `pool_claims_enabled` stays 0.
ALTER TABLE pool_tasks ADD COLUMN quota_snapshot_refs TEXT
  CHECK (quota_snapshot_refs IS NULL OR json_valid(quota_snapshot_refs));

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
