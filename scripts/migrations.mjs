import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const files = readdirSync(join(root, "migrations")).filter(f => f.endsWith(".sql")).sort();
const read = path => readFileSync(join(root, path), "utf8");

// Only strip duplicate single-column ALTERs. Preserve compound statements,
// trigger bodies and comments for SQLite's own parser.
function upgrade(file, sql) {
  let source = read(join("migrations", file));
  if (file === "0001_participant_admin.sql") {
    // The historical migration promotes a well-known ID. Existing grants must
    // survive unchanged, even if schema.sql was used without a migration ledger.
    source = source.replace(/^UPDATE participants SET is_admin = 1 WHERE id = 'user';$/m, "");
  }
  if (file === "0008_tasks_idempotency_flags.sql" &&
      sql("SELECT name FROM sqlite_master WHERE name IN ('system_flags','tasks')").length) {
    // Never recreate absent switches as enabled on a partially migrated DB.
    source = source.replace(/INSERT OR IGNORE INTO system_flags[^;]+;/, "");
  }
  const columns = new Map();
  return source.replace(/^ALTER\s+TABLE\s+(\w+)\s+ADD\s+COLUMN\s+(\w+)[^;]*;/gim,
    (statement, table, column) => {
      if (!columns.has(table)) {
        columns.set(table, new Set(sql(`PRAGMA table_info(${table})`).map(r => r.name)));
      }
      return columns.get(table).has(column) ? "" : statement;
    });
}

/**
 * Read-only duplicate pre-check for the global
 * `recovery_request_id` uniqueness that 0029 relies on (#33).
 * SELECT only: it never writes, so it is safe to run against
 * production before any remote application is approved. Sources
 * that do not exist yet (the normal pre-0029 state) are skipped.
 * Returns one entry per source with duplicates; an empty array
 * means the global UNIQUE can be applied safely. Only counts are
 * reported, never the request-id values themselves.
 */
export function checkRecoveryRequestIdDuplicates(sql) {
  const sources = [];
  if (sql("SELECT name FROM sqlite_master WHERE type='table' AND name='delivery_recovery_audit'").length) {
    sources.push(["delivery_recovery_audit.recovery_request_id",
      `SELECT COUNT(*) AS duplicate_values FROM (
         SELECT recovery_request_id FROM delivery_recovery_audit
          WHERE recovery_request_id IS NOT NULL
          GROUP BY recovery_request_id HAVING COUNT(*) > 1)`]);
  }
  if (sql("PRAGMA table_info(delivery_outbox)").some(r => r.name === "last_recovery_request_id")) {
    sources.push(["delivery_outbox.last_recovery_request_id",
      `SELECT COUNT(*) AS duplicate_values FROM (
         SELECT last_recovery_request_id FROM delivery_outbox
          WHERE last_recovery_request_id IS NOT NULL
          GROUP BY last_recovery_request_id HAVING COUNT(*) > 1)`]);
  }
  return sources
    .map(([source, query]) => ({ source, duplicateValues: sql(query)[0].duplicate_values }))
    .filter(entry => entry.duplicateValues > 0);
}

// Rerunning after interruption is supported: each migration must tolerate
// partial execution. Quiesce writes and run just one migration process.
export function migrate(sql) {
  sql(`CREATE TABLE IF NOT EXISTS schema_migrations (
    id TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);
  // Production ledgers recorded ids without the .sql suffix
  // (e.g. 0024_diag_log). Compare in canonical filename form,
  // in memory only, so an already-applied migration is never
  // re-run just because its ledger spelling differs. Stored
  // ledger rows are never rewritten or deleted: the existing
  // ledger is production history, and production-only rows
  // (0024_diag_log) stay byte-identical. Canonicalizing the
  // stored spelling, if ever wanted, is a separate reviewed
  // change, not a side effect of running migrations.
  const storedIds = sql("SELECT id FROM schema_migrations").map(r => r.id);
  const applied = new Set(storedIds.map(id => id.endsWith(".sql") ? id : id + ".sql"));
  const pending = files.filter(f => !applied.has(f));
  function mark(file) {
    if (!/^[\w-]+\.sql$/.test(file)) throw new Error("Invalid migration filename");
    return `INSERT INTO schema_migrations (id) VALUES ('${file}');`;
  }
  if (!sql("SELECT name FROM sqlite_master WHERE type='table' AND name='participants'").length) {
    if (storedIds.length || sql("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '\\_%' ESCAPE '\\' AND name != 'schema_migrations'").length) {
      throw new Error("Unexpected database contents, refusing initialization");
    }
    sql([read("schema.sql"), ...files.map(mark)].join("\n"));
  } else {
    // Before 0029's global UNIQUE(recovery_request_id) lands,
    // prove read-only that no existing source already holds
    // duplicates; applying over duplicates would fail mid-run.
    if (pending.includes("0029_delivery_recovery.sql")) {
      const duplicates = checkRecoveryRequestIdDuplicates(sql);
      if (duplicates.length) {
        throw new Error(
          "Duplicate recovery_request_id values block 0029: " +
          duplicates.map(d => `${d.source} has ${d.duplicateValues} duplicated value(s)`).join("; ") +
          ". Resolve them under a separate reviewed change; nothing was written.");
      }
    }
    for (const file of pending) sql(upgrade(file, sql) + "\n" + mark(file));
  }
  // A stale ledger alone is insufficient proof that the current Worker
  // can use the database. LIMIT 0 checks column names without reading rows.
  sql(`SELECT tasks.mapping_id, tasks.max_retries, tasks.receipt_json,
        tasks.manifest_json, tasks.published_by, tasks.expires_at, tasks.claimed_at,
        agent_mappings.registry_revision, approvals.mapping_id, approvals.decided_by,
        messages.client_msg_hash, messages.write_nonce, messages.redacted_at,
        attachments.upload_state, pending_file_deletes.id, task_sessions.parent_hash, task_sessions.mapping_id,
        oauth_bindings.participant_token_hash, oauth_bindings.revoked_at, browser_sessions.parent_hash,
        delivery_outbox.idempotency_key, delivery_outbox.status, system_flags.value,
        delivery_outbox.attempt_fence, delivery_outbox.execution_evidence,
        delivery_outbox.replay_eligible, delivery_outbox.recovery_generation,
        delivery_outbox.execution_unknown, delivery_alerts.reason_code,
        delivery_recovery_audit.recovery_request_id,
        tasks.claim_request_id, tasks.terminal_reason,
        pool_tasks.claim_id, pool_tasks.fence_generation, pool_tasks.actual_executor_id,
        pool_tasks.excluded_account_pools, pool_executors.quota_headroom,
        pool_authorizations.authorized, pool_delegations.approval_ref
      FROM tasks, agent_mappings, approvals, messages, attachments,
           pending_file_deletes, task_sessions, oauth_bindings, browser_sessions, delivery_outbox, delivery_alerts, delivery_recovery_audit, system_flags,
           pool_tasks, pool_executors, pool_authorizations, pool_delegations LIMIT 0`);
  if (sql("PRAGMA foreign_key_check").length) throw new Error("Foreign key check failed");
  return pending;
}
