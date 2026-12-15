// Run the same migrations as the D1 CLI against synthetic legacy data.
// Requires Git history for the pinned source snapshots and Node 22.13+.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { rehearseRollback } from "./rollback.mjs";
import { checkRecoveryRequestIdDuplicates, migrate } from "../scripts/migrations.mjs";

// Legacy snapshot refs are operator-supplied (comma-separated, oldest
// first) because they may point at commits outside this repository.
// Without them the legacy-history rehearsal below is skipped; with
// them, a missing git binary or ref is a hard failure, not a skip.
const legacyRefs = (process.env.LEGACY_MIGRATION_SNAPSHOT_REFS ?? "")
  .split(",").map(ref => ref.trim()).filter(Boolean);
const production = legacyRefs[0];
const latest = legacyRefs[legacyRefs.length - 1];
function database() {
  const db = new DatabaseSync(":memory:");
  return sql => /^(SELECT|PRAGMA)/i.test(sql) ? db.prepare(sql).all() : db.exec(sql);
}
function shape(sql) {
  return sql("SELECT name, type FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name")
    .map(({ name, type }) => type === "index"
      ? [name, sql(`PRAGMA index_info(${name})`).map(r => r.name)]
      : [name,
         sql(`PRAGMA table_info(${name})`).map(({cid, ...column}) => column)
           .sort((a,b) => a.name.localeCompare(b.name)),
         sql(`PRAGMA foreign_key_list(${name})`).map(({id, ...key}) => key)
           .sort((a,b) => a.from.localeCompare(b.from))]);
}
const fresh = database();
const files = migrate(fresh);
assert.deepEqual(files, readdirSync("migrations").filter(f => f.endsWith(".sql")).sort());
for (const file of ["0008_tasks_idempotency_flags.sql", "0020_queue.sql",
  "0021_message_digest.sql", "0022_approval_decisions.sql", "0023_oauth_bindings.sql"]) assert(files.includes(file));
assert.deepEqual(migrate(fresh), []);
console.log("Fresh install and rerun OK");

// Production ledger spelling: ids recorded without the .sql suffix
// (plus a production-only 0024_diag_log) must be recognized as
// applied and never re-run, while the stored ledger rows stay
// byte-identical: normalization is comparison-only and migrate()
// never rewrites or deletes existing ledger history.
const legacyLedger = database();
legacyLedger(readFileSync("schema.sql", "utf8"));
for (const file of files.filter(f =>
  f !== "0028_delivery_ack_fence.sql" && f !== "0029_delivery_recovery.sql"))
  legacyLedger(`INSERT INTO schema_migrations(id) VALUES ('${file.replace(/\.sql$/, "")}')`);
legacyLedger("INSERT INTO schema_migrations(id) VALUES ('0024_diag_log')");
const ledgerBefore = legacyLedger("SELECT id, applied_at FROM schema_migrations ORDER BY id");
assert.deepEqual(migrate(legacyLedger),
  ["0028_delivery_ack_fence.sql", "0029_delivery_recovery.sql"]);
const ledgerAfter = legacyLedger("SELECT id, applied_at FROM schema_migrations ORDER BY id");
assert.deepEqual(
  ledgerAfter.filter(r =>
    r.id !== "0028_delivery_ack_fence.sql" && r.id !== "0029_delivery_recovery.sql"),
  ledgerBefore,
  "existing ledger rows are never rewritten or deleted");
assert.ok(ledgerAfter.some(r => r.id === "0024_diag_log"), "production-only id preserved as recorded");
assert.ok(!ledgerAfter.some(r => r.id === "0024_diag_log.sql"), "no canonicalized duplicate row written");
assert.deepEqual(migrate(legacyLedger), []);
assert.deepEqual(
  legacyLedger("SELECT id, applied_at FROM schema_migrations ORDER BY id"), ledgerAfter,
  "rerun leaves the ledger untouched");
console.log("legacy ledger comparison-only normalization OK");

// 0029 duplicate pre-check (#33): read-only SELECT detection of
// duplicate recovery_request_id values blocks the migration
// before anything is written; distinct values pass.
const dupCheck = database();
dupCheck(readFileSync("schema.sql", "utf8"));
for (const file of files.filter(f => f !== "0029_delivery_recovery.sql"))
  dupCheck(`INSERT INTO schema_migrations(id) VALUES ('${file}')`);
dupCheck(`INSERT INTO participants(id, display_name, kind, token_hash)
            VALUES ('duet','Duet','agent','fixture');
          INSERT INTO delivery_outbox
            (event_type, recipient_participant_id, idempotency_key, status,
             last_recovery_request_id)
          VALUES ('mention','duet','dup-check-1','dead','shared-request-id'),
                 ('mention','duet','dup-check-2','dead','shared-request-id'),
                 ('mention','duet','dup-check-3','dead','unique-request-id')`);
const dupLedgerBefore = dupCheck("SELECT id FROM schema_migrations ORDER BY id");
assert.deepEqual(checkRecoveryRequestIdDuplicates(dupCheck),
  [{ source: "delivery_outbox.last_recovery_request_id", duplicateValues: 1 }],
  "duplicate recovery_request_id detected read-only");
assert.throws(() => migrate(dupCheck), /Duplicate recovery_request_id values block 0029/);
assert.deepEqual(dupCheck("SELECT id FROM schema_migrations ORDER BY id"),
  dupLedgerBefore, "blocked pre-check writes nothing");
assert.equal(
  dupCheck("SELECT COUNT(*) AS n FROM delivery_outbox")[0].n, 3,
  "pre-check leaves rows untouched");
dupCheck("UPDATE delivery_outbox SET last_recovery_request_id = 'fixed-request-id' WHERE idempotency_key = 'dup-check-2'");
assert.deepEqual(checkRecoveryRequestIdDuplicates(dupCheck), []);
assert.deepEqual(migrate(dupCheck), ["0029_delivery_recovery.sql"],
  "distinct recovery_request_id values let 0029 apply");
console.log("0029 recovery_request_id duplicate pre-check OK");
const hasLegacyHistory = legacyRefs.length > 0;
if (hasLegacyHistory) {
  if (legacyRefs.length < 2)
    throw new Error("LEGACY_MIGRATION_SNAPSHOT_REFS needs at least two refs (oldest first)");
  for (const ref of legacyRefs)
    execFileSync("git", ["cat-file", "-e", ref + "^{commit}"], { stdio: "ignore" });
} else {
  console.log("Legacy-history migration rehearsal skipped (LEGACY_MIGRATION_SNAPSHOT_REFS not set)");
}
for (const ref of hasLegacyHistory ? legacyRefs : []) {
  const sql = database();
  sql(execFileSync("git", ["show", ref + ":schema.sql"], { encoding: "utf8" }));
  sql(`INSERT INTO participants(id, display_name, kind, token_hash) VALUES ('user','Fake','human','fixture');
       INSERT INTO rooms(id,name) VALUES ('demo','Demo');
       INSERT INTO messages(room_id,author_id,body) VALUES ('demo','user','legacy');`);
  if (ref !== production) {
    sql(`UPDATE system_flags SET value='0' WHERE key='agent_writes_enabled';
         DELETE FROM system_flags WHERE key='retry_enabled';
         INSERT INTO tasks(task_id, task_revision, assigned_agent_id) VALUES ('legacy',1,'muse');
         UPDATE messages SET client_msg_id='old';`);
  }
  if (ref === latest) {
    // Realistic managed ledger: apply only files added after this baseline.
    const recorded = execFileSync("git", ["ls-tree", "--name-only", latest + ":migrations"],
      { encoding: "utf8" }).trim().split("\n").filter(f => f.endsWith(".sql"));
    for (const name of recorded) {
      assert(files.includes(name));
      sql(`INSERT INTO schema_migrations(id) VALUES ('${name}')`);
    }
    assert.deepEqual(migrate(sql), files.filter(file => !recorded.includes(file)));
  } else {
    // Interrupt 0020 before recording its id. Recovery must skip the existing column.
    assert.throws(() => migrate(statement => {
      if (statement.includes("ALTER TABLE tasks ADD COLUMN mapping_id")) {
        sql("ALTER TABLE tasks ADD COLUMN mapping_id TEXT");
        throw new Error("interrupted");
      }
      return sql(statement);
    }), /interrupted/);
    assert(migrate(sql).includes("0020_queue.sql"));
  }
  assert.deepEqual(migrate(sql), []);
  assert.deepEqual(shape(sql), shape(fresh));
  assert.equal(sql("SELECT is_admin FROM participants")[0].is_admin, 0);
  assert.equal(sql("SELECT body FROM messages")[0].body, "legacy");
  assert.equal(sql("SELECT client_msg_hash FROM messages")[0].client_msg_hash, null);
  assert.equal(sql("SELECT * FROM agent_mappings").length, 0);
  if (ref !== production) {
    assert.equal(sql("SELECT mapping_id FROM tasks")[0].mapping_id, null);
    assert.equal(sql("SELECT value FROM system_flags WHERE key='agent_writes_enabled'")[0].value, "0");
    assert.equal(sql("SELECT * FROM system_flags WHERE key='retry_enabled'").length, 0);
  }
  // Legacy clients still read and insert messages without optional columns.
  sql("INSERT INTO messages(room_id,author_id,body) VALUES ('demo','user','after')");
  assert.equal(sql("SELECT body FROM messages ORDER BY id")[1].body, "after");
  assert.deepEqual(sql("PRAGMA foreign_key_check"), []);
  assert.equal(sql("PRAGMA integrity_check")[0].integrity_check, "ok");
  console.log(ref, "upgrade, recovery, schema parity, legacy writes and rerun OK");
}

for (const table of ["task_sessions", "oauth_bindings", "delivery_outbox", "delivery_alerts", "delivery_recovery_audit"]) {
  const stale = database();
  migrate(stale);
  stale("DROP TABLE " + table);
  assert.throws(() => migrate(stale), new RegExp(table));
}
console.log("Stale migration ledger rejected");

if (hasLegacyHistory) await rehearseRollback(production, files);
