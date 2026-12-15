/** Local execution records. All grants are explicit, revocable and checked
 * in the same D1 write as the operation they authorize. */
import { APPROVED_POLICY_COMMIT, digest, validateManifest, validateReceipt, type Manifest, type Receipt } from "./os.js";
import { RoomError } from "./errors.js";
import type { Env, Participant } from "./types.js";

export const FLAG_KEYS = [
  "agent_writes_enabled",
  "new_assignments_enabled",
  "claim_renewal_enabled",
  "retry_enabled",
  "auto_publish_enabled",
  "dispatcher_enabled",
  "pool_claims_enabled",
] as const;
export type FlagKey = (typeof FLAG_KEYS)[number];

const FLAG_DEFAULTS: Record<FlagKey, string> = {
  agent_writes_enabled: "0",
  new_assignments_enabled: "0",
  claim_renewal_enabled: "0",
  retry_enabled: "0",
  auto_publish_enabled: "0",
  dispatcher_enabled: "0",
  // Task Pool step 3 execution gate (claim/lease/release). Off by
  // default: the pool is a candidate feature, not live behaviour.
  pool_claims_enabled: "0",
};

/** Read one flag; missing table/row falls back to the safe default. */
export async function getFlag(env: Env, key: FlagKey): Promise<boolean> {
  try {
    const row = await env.DB.prepare(
      `SELECT value FROM system_flags WHERE key = ?`,
    )
      .bind(key)
      .first<{ value: string }>();
    return row?.value === "1";
  } catch {
    return false;
  }
}

export async function listFlags(env: Env): Promise<Record<string, string>> {
  const out: Record<string, string> = { ...FLAG_DEFAULTS };
  try {
    const { results } = await env.DB.prepare(
      `SELECT key, value FROM system_flags`,
    ).all<{ key: string; value: string }>();
    for (const r of results) if (Object.hasOwn(out, r.key) && r.value === "1") out[r.key] = "1";
  } catch {
    /* table not migrated yet: report defaults */
  }
  return out;
}

export async function setFlag(
  env: Env,
  key: unknown,
  value: unknown,
): Promise<Record<string, string>> {
  if (typeof key !== "string" || !(FLAG_KEYS as readonly string[]).includes(key)) {
    throw new RoomError(
      `key must be one of: ${FLAG_KEYS.join(", ")}`,
      400,
    );
  }
  const normalized =
    value === true || value === 1 || value === "1"
      ? "1"
      : value === false || value === 0 || value === "0"
        ? "0"
        : null;
  if (normalized === null) {
    throw new RoomError("value must be 0 or 1.", 400);
  }
  const change = env.DB.prepare(
    `INSERT INTO system_flags (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  )
    .bind(key, normalized);
  if (key === "agent_writes_enabled" && normalized === "0") {
    await env.DB.batch([change, invalidateLeases(env)]);
    await expireOutboxLeases(env);
  } else {
    await change.run();
    if (key === "dispatcher_enabled" && normalized === "0") {
      await expireOutboxLeases(env);
    }
  }
  return listFlags(env);
}

/** Emergency stop: agent writes (messages, claims) blocked when off. */
export async function requireAgentWritesEnabled(
  env: Env,
  participant: Participant,
): Promise<void> {
  if (participant.kind !== "agent") return;
  if (!(await getFlag(env, "agent_writes_enabled"))) {
    throw new RoomError(
      "Agent writes are currently disabled by the admin (emergency stop).",
      503,
    );
  }
}

export interface TaskRow {
  task_id: string;
  task_revision: number;
  project_id: string | null;
  assigned_agent_id: string;
  status: string;
  claim_id: string | null;
  claimed_by: string | null;
  lease_expires_at: string | null;
  retry_count: number;
  manifest_hash: string | null;
  manifest_ref: string | null;
  receipt_ref: string | null;
  approval_ref: string | null;
  side_effects: number;
  manifest_json: string | null;
  receipt_json: string | null;
  max_retries: number;
  claimed_at: string | null;
  expires_at: string | null;
  published_at: string | null;
  claim_request_id: string | null;
  terminal_reason: string | null;
  created_at: string;
  updated_at: string;
}

function taskView(r: TaskRow, includeFence = false) {
  const receipt: Receipt | null = r.receipt_json ? JSON.parse(r.receipt_json) : null;
  const manifest: Manifest | null = r.manifest_json ? JSON.parse(r.manifest_json) : null;
  return {
    taskId: r.task_id,
    taskRevision: r.task_revision,
    projectId: r.project_id,
    assignedAgentId: r.assigned_agent_id,
    // The legacy SQLite CHECK uses blocked for all non-completed reports.
    status: receipt?.status ?? r.status,
    manifest,
    receipt,
    maxRetries: r.max_retries,
    claimedAt: r.claimed_at,
    expiresAt: r.expires_at,
    publishedAt: r.published_at,
    // A losing parallel client must never learn the winning fence from reads.
    claimId: includeFence ? r.claim_id : null,
    claimedBy: r.claimed_by,
    leaseExpiresAt: r.lease_expires_at,
    retryCount: r.retry_count,
    manifestHash: r.manifest_hash,
    manifestRef: r.manifest_ref,
    receiptRef: r.receipt_ref,
    approvalRef: r.approval_ref,
    sideEffects: r.side_effects === 1,
    terminalReason: r.terminal_reason,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

type Payload = Record<string, unknown>;

// ISO strings, UTC and exactly three fractional digits, ordered by the database
// clock at execution time rather than the worker clock before a network roundtrip.
const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";

function invalidateLeases(env: Env) {
  return env.DB.prepare(
    `UPDATE tasks SET lease_expires_at = ${NOW}, updated_at = ${NOW}
       WHERE status = 'claimed' AND lease_expires_at > ${NOW}`,
  );
}

/**
 * Expire outbox leases alongside task leases on a stop. Best-effort:
 * the stop itself must never fail because the outbox table is not
 * migrated yet, and reclaim re-checks the flags either way.
 */
async function expireOutboxLeases(env: Env): Promise<void> {
  try {
    await env.DB.prepare(
      `UPDATE delivery_outbox
          SET lease_expires_at = ${NOW}, ack_deadline_at = ${NOW}, updated_at = ${NOW}
        WHERE status IN ('leased', 'delivered') AND lease_expires_at > ${NOW}`,
    ).run();
  } catch {
    try {
      // Pre-0028 schema: expire the lease column that exists.
      await env.DB.prepare(
        `UPDATE delivery_outbox SET lease_expires_at = ${NOW}, updated_at = ${NOW}
          WHERE status IN ('leased', 'delivered') AND lease_expires_at > ${NOW}`,
      ).run();
    } catch {
      /* outbox not migrated yet; reclaim predicates still gate delivery */
    }
  }
}

/**
 * Give every expired lease an explicit outcome instead of a silent
 * stall (#18). A task past its manifest deadline, a side-effecting
 * claim whose lease lapsed, and a claim with no retries left become
 * terminal `blocked` with a recorded reason. A side-effect-free claim
 * with retries left returns to `pending` (the recovery path) only
 * while retries are enabled, counting the lost attempt. Terminal
 * transitions never revive work: they clear the lease and keep the
 * claim audit fields. Best-effort before migration 0027 lands.
 */
export async function recoverExpiredLeases(
  env: Env,
  options: { recover?: boolean; taskId?: string; taskRevision?: number } = {},
): Promise<void> {
  const statements = [
    env.DB.prepare(
      `UPDATE tasks SET status = 'blocked', terminal_reason = 'task_expired',
              lease_expires_at = NULL, updated_at = ${NOW}
        WHERE status IN ('pending', 'claimed')
          AND expires_at IS NOT NULL AND expires_at <= ${NOW}`,
    ),
    env.DB.prepare(
      `UPDATE tasks SET status = 'blocked', terminal_reason = 'lease_expired_side_effects',
              lease_expires_at = NULL, updated_at = ${NOW}
        WHERE status = 'claimed' AND lease_expires_at <= ${NOW} AND side_effects = 1`,
    ),
    env.DB.prepare(
      `UPDATE tasks SET status = 'blocked', terminal_reason = 'lease_expired_retries_exhausted',
              lease_expires_at = NULL, updated_at = ${NOW}
        WHERE status = 'claimed' AND lease_expires_at <= ${NOW}
          AND retry_count >= max_retries`,
    ),
  ];
  // Recovery to pending runs at claim time (after the retry flag
  // check) and from the scheduled backstop. Read paths terminalize
  // only, so a read never silently converts a gated reclaim into a
  // fresh claim.
  if (options.recover) {
    // Claim-time recovery is scoped to the task being claimed; the
    // scheduled backstop recovers globally. Scoping keeps one task's
    // claim from silently converting another task's gated reclaim.
    const scoped = options.taskId !== undefined;
    statements.push(env.DB.prepare(
      `UPDATE tasks SET status = 'pending', claim_id = NULL, claimed_by = NULL,
              claimed_at = NULL, lease_expires_at = NULL, claim_request_id = NULL,
              retry_count = retry_count + 1, updated_at = ${NOW}
        WHERE status = 'claimed' AND lease_expires_at <= ${NOW}
          AND side_effects = 0 AND retry_count < max_retries
          AND ${enabled("retry_enabled")}
          ${scoped ? "AND task_id = ? AND task_revision = ?" : ""}`,
    ).bind(...(scoped ? [options.taskId, options.taskRevision] : [])));
  }
  try {
    await env.DB.batch(statements);
  } catch {
    /* pre-0027 database: claim predicates still gate execution */
  }
}

function isOperator(p: Participant) {
  return p.kind === "human" && p.isAdmin;
}

function requireOperator(p: Participant) {
  if (!isOperator(p)) throw new RoomError("Human administrator required.", 403);
}

export async function emergencyStop(env: Env, participant: Participant) {
  requireOperator(participant);
  // Resuming must never make a pre-stop lease usable again.
  await env.DB.batch([
    env.DB.prepare(`UPDATE system_flags SET value = '0'
      WHERE key IN (${FLAG_KEYS.map(() => "?").join(",")})`).bind(...FLAG_KEYS),
    invalidateLeases(env),
  ]);
  await expireOutboxLeases(env);
  return listFlags(env);
}

function positive(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
    throw new RoomError(field + " must be a positive integer.", 400);
  return value;
}

function reference(value: unknown, field: string): string {
  if (typeof value !== "string" || !value || value !== value.trim() ||
      value.length > 2048 || /[\x00-\x1f\x7f]/.test(value))
    throw new RoomError("Invalid " + field, 400);
  return value;
}

function leaseSeconds(value: unknown) {
  const secs = value === undefined ? 900 : positive(value, "lease_seconds");
  if (secs > 86400) throw new RoomError("Lease exceeds 24 hours.", 400);
  return secs;
}

export async function listAgentMappings(env: Env, participant: Participant) {
  requireOperator(participant);
  return (await env.DB.prepare(
    `SELECT participant_id AS participantId, agent_id AS agentId, registry_revision AS registryRevision
     FROM agent_mappings ORDER BY participant_id`,
  ).all<{participantId: string; agentId: string; registryRevision: number}>()).results;
}

export async function setAgentMapping(env: Env, participant: Participant, payload: Payload) {
  requireOperator(participant);
  const participantId = reference(payload.participant_id, "participant_id");
  if (payload.agent_id === null) {
    await env.DB.prepare("DELETE FROM agent_mappings WHERE participant_id = ?")
      .bind(participantId).run();
    return { participantId, agentId: null };
  }

  const agentId = reference(payload.agent_id, "agent_id");
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(agentId))
    throw new RoomError("Invalid OS agent ID.", 400);
  const registryRevision = positive(payload.registry_revision, "registry_revision");
  // Revoke before assigning a different identity. Repeating a grant preserves
  // the mapping epoch, but revoking and re-granting can never revive old work.
  const row = await env.DB.prepare(
    `INSERT INTO agent_mappings (participant_id, agent_id, mapping_id, approved_by, registry_revision)
     SELECT id, ?, ?, ?, ? FROM participants
       WHERE id = ? AND kind = 'agent' AND deleted_at IS NULL
     ON CONFLICT(participant_id) DO UPDATE SET agent_id = excluded.agent_id
       WHERE agent_id = excluded.agent_id AND registry_revision = excluded.registry_revision
     ON CONFLICT(agent_id) DO NOTHING
     RETURNING participant_id`,
  ).bind(agentId, crypto.randomUUID(), participant.id, registryRevision, participantId).first();
  if (!row) throw new RoomError("Unknown agent or conflicting grant. Revoke before replacing.", 409);
  return { participantId, agentId, registryRevision };
}

// The preflight gives clients a useful 503. The SQL predicate below protects
// the actual state change even when a stop races an in-flight request.
async function requireFlags(env: Env, ...keys: FlagKey[]) {
  const flags = await listFlags(env);
  if (keys.some(key => flags[key] !== "1"))
    throw new RoomError("Operation disabled or controls unavailable.", 503);
}

export function enabled(...keys: FlagKey[]) {
  return keys.map(key =>
    `EXISTS (SELECT 1 FROM system_flags WHERE key = '${key}' AND value = '1')`
  ).join(" AND ");
}

const APPROVED = `a.kind = 'task' AND a.status = 'approved'
  AND EXISTS (SELECT 1 FROM participants h WHERE h.id = a.decided_by
    AND h.kind = 'human' AND h.is_admin = 1 AND h.deleted_at IS NULL)`;

const MAPPING = `FROM agent_mappings m JOIN participants p ON p.id = m.participant_id
  WHERE p.kind = 'agent' AND p.deleted_at IS NULL`;

export const BOUND = `${MAPPING} AND m.mapping_id = tasks.mapping_id
  AND m.agent_id = tasks.assigned_agent_id
  AND m.registry_revision = json_extract(tasks.manifest_json, '$.registry_revision')`;

export function currentAuthorization() {
  return `expires_at > ${NOW}
  AND json_extract(tasks.manifest_json, '$.policy_commit') = '${APPROVED_POLICY_COMMIT}'
  AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.task_id = tasks.task_id
                    AND t.task_revision > tasks.task_revision)
  AND EXISTS (SELECT 1 FROM approvals a WHERE a.id = tasks.approval_ref AND ${APPROVED}
    AND json_extract(a.payload, '$.manifest') = tasks.manifest_json
    AND json_extract(a.payload, '$.manifest_ref') = tasks.manifest_ref
    AND a.mapping_id = tasks.mapping_id
    AND json_extract(a.payload, '$.max_retries') = tasks.max_retries)`;
}

export async function createTask(env: Env, participant: Participant, payload: Payload) {
  requireOperator(participant);
  await requireFlags(env, "new_assignments_enabled", "agent_writes_enabled");
  const rawExpiry = (payload.manifest as { expires_at?: unknown } | undefined)?.expires_at;
  if (typeof rawExpiry === "string" && Date.parse(rawExpiry) <= Date.now())
    throw new RoomError(
      `Approval expired at ${rawExpiry}. Expired approvals are kept as history ` +
      "and never reassigned; create a fresh approval.",
      409, "manifest_expired",
    );
  const manifest = validateManifest(payload.manifest);
  const ref = reference(payload.manifest_ref, "manifest_ref");
  const retries = payload.max_retries === undefined ? 0 : payload.max_retries;
  if (typeof retries !== "number" || !Number.isInteger(retries) || retries < 0 || retries > 10)
    throw new RoomError("max_retries must be an integer from 0 through 10.", 400);
  if (Object.keys(payload).some(k => !["manifest", "manifest_ref", "max_retries"].includes(k)))
    throw new RoomError("Unsupported assignment field.", 400);
  const approval = await env.DB.prepare(
    `SELECT a.payload FROM approvals a WHERE a.id = ? AND ${APPROVED}`,
  ).bind(manifest.approval_ref).first<{payload: string}>();
  const scope = { manifest, manifest_ref: ref, max_retries: retries };
  if (!approval || await digest(JSON.parse(approval.payload)) !== await digest(scope))
    throw new RoomError("Missing or mismatched task authorization.", 403, "authorization_mismatch");
  if (Date.parse(manifest.expires_at) <= Date.now())
    throw new RoomError(
      `Approval ${manifest.approval_ref} expired at ${manifest.expires_at}. ` +
      "Expired approvals are kept as history and never reassigned; create a fresh approval.",
      409, "manifest_expired",
    );

  const expires = new Date(manifest.expires_at).toISOString();
  const effects = manifest.authorized_actions.some(item => item.action === "create_new");
  // A revoked or changed approval cannot win between digest verification and INSERT.
  // Keep the exact approved JSON key order for comparison on later transitions.
  const insert = env.DB.prepare(
    `INSERT INTO tasks (task_id, task_revision, project_id, assigned_agent_id, manifest_hash,
          manifest_ref, approval_ref, side_effects, mapping_id, manifest_json, expires_at, max_retries)
     SELECT ?, ?, ?, m.agent_id, ?, ?, a.id, ?, m.mapping_id, json_extract(a.payload, '$.manifest'), ?, ?
       FROM approvals a JOIN agent_mappings m ON m.agent_id = ?
       JOIN participants p ON p.id = m.participant_id
      WHERE m.registry_revision = ? AND p.kind = 'agent' AND p.deleted_at IS NULL
        AND a.id = ? AND a.payload = ? AND a.mapping_id = m.mapping_id AND ${APPROVED} AND ? > ${NOW}
        AND ${enabled("agent_writes_enabled", "new_assignments_enabled")}
        AND ? = (SELECT COALESCE(MAX(task_revision), 0) + 1 FROM tasks WHERE task_id = ?)
        AND NOT EXISTS (SELECT 1 FROM tasks WHERE task_id = ?
          AND (status IN ('pending','claimed') OR project_id IS NOT ?))
     ON CONFLICT(task_id, task_revision) DO NOTHING RETURNING *`,
  ).bind(manifest.task_id, manifest.revision, manifest.project_id, await digest(manifest),
    ref, effects ? 1 : 0, expires, retries, manifest.assigned_agent_id,
    manifest.registry_revision, manifest.approval_ref, approval.payload, expires,
    manifest.revision, manifest.task_id, manifest.task_id, manifest.project_id);
  // Record the assignment delivery in the same batch. The SELECT only
  // finds a row when the task exists after the insert, and the
  // idempotency key keeps replays to a single outbox row. Delivery
  // stays gated by dispatcher_enabled at claim time.
  const enqueue = env.DB.prepare(
    `INSERT OR IGNORE INTO delivery_outbox
       (event_type, task_id, task_revision, recipient_participant_id, idempotency_key)
     SELECT 'task_assigned', tasks.task_id, tasks.task_revision, m.participant_id,
            'task_assigned:' || tasks.task_id || ':' || tasks.task_revision || ':' || m.participant_id
       FROM tasks
       JOIN agent_mappings m ON m.agent_id = tasks.assigned_agent_id
       JOIN participants p ON p.id = m.participant_id AND p.deleted_at IS NULL
      WHERE tasks.task_id = ? AND tasks.task_revision = ?`,
  ).bind(manifest.task_id, manifest.revision);
  const [created] = await env.DB.batch<TaskRow>([insert, enqueue]);
  const row = created.results[0];
  if (row) return taskView(row);
  // Idempotent assignment: a repeat of the same approved assignment
  // (double click, retry after a lost response) returns the existing
  // task as success instead of a generic failure (#18).
  const existing = await env.DB.prepare(
    `SELECT * FROM tasks WHERE task_id = ? AND task_revision = ?`,
  ).bind(manifest.task_id, manifest.revision).first<TaskRow>();
  if (existing && existing.approval_ref === manifest.approval_ref
      && existing.manifest_hash === await digest(manifest)) {
    return taskView(existing);
  }
  if (existing) {
    throw new RoomError(
      `Task ${manifest.task_id} revision ${manifest.revision} already exists under a different approval.`,
      409, "assignment_conflict",
    );
  }
  const mapped = await env.DB.prepare(
    `SELECT 1 AS ok FROM agent_mappings m JOIN participants p ON p.id = m.participant_id
       JOIN approvals a ON a.mapping_id = m.mapping_id
      WHERE a.id = ? AND m.agent_id = ? AND m.registry_revision = ?
        AND p.kind = 'agent' AND p.deleted_at IS NULL`,
  ).bind(manifest.approval_ref, manifest.assigned_agent_id, manifest.registry_revision).first();
  if (!mapped) {
    throw new RoomError(
      `No live mapping for agent ${manifest.assigned_agent_id} at registry revision ${manifest.registry_revision}.`,
      409, "mapping_unavailable",
    );
  }
  const sequence = await env.DB.prepare(
    `SELECT COALESCE(MAX(task_revision), 0) + 1 AS next,
       EXISTS (SELECT 1 FROM tasks WHERE task_id = ?
         AND (status IN ('pending','claimed') OR project_id IS NOT ?)) AS blocked
     FROM tasks WHERE task_id = ?`,
  ).bind(manifest.task_id, manifest.project_id, manifest.task_id).first<{ next: number; blocked: number }>();
  if (sequence && sequence.next !== manifest.revision)
    throw new RoomError("Task revision is out of sequence.", 409, "revision_conflict");
  if (sequence?.blocked)
    throw new RoomError("An active revision of this task already exists.", 409, "active_revision_exists");
  throw new RoomError("Assignment conflicted with a concurrent change; read the current state and retry.", 409, "assignment_conflict");
}

function visibility(p: Participant) {
  return isOperator(p)
    ? { sql: "1", params: [] }
    : { sql: `EXISTS (SELECT 1 ${BOUND} AND m.participant_id = ?)`, params: [p.id] };
}

export async function listTasks(env: Env, participant: Participant) {
  await recoverExpiredLeases(env);
  const scope = visibility(participant);
  const { results } = await env.DB.prepare(
    `SELECT * FROM tasks WHERE ${scope.sql}
     ORDER BY created_at DESC, task_id, task_revision DESC LIMIT 200`,
  ).bind(...scope.params).all<TaskRow>();
  return results.map(r => taskView(r));
}

export async function getTask(env: Env, participant: Participant, taskId: string, revision?: number) {
  await recoverExpiredLeases(env);
  return taskView(await readTask(env, participant, taskId, revision));
}

async function readTask(env: Env, participant: Participant, taskId: string, revision?: number) {
  const scope = visibility(participant);
  const rev = revision === undefined ? [] : [positive(revision, "task_revision")];
  const row = await env.DB.prepare(
    `SELECT * FROM tasks WHERE task_id = ? AND ${scope.sql}
      ${rev.length ? "AND task_revision = ?" : ""}
     ORDER BY task_revision DESC LIMIT 1`,
  ).bind(taskId, ...scope.params, ...rev).first<TaskRow>();
  if (!row) throw new RoomError("Task not found.", 404);
  return row;
}

const ASSIGNED = `EXISTS (SELECT 1 ${BOUND} AND m.participant_id = ?)`;
const LEASE = `min(expires_at, strftime('%Y-%m-%dT%H:%M:%fZ','now','+' || ? || ' seconds'))`;
function currentHolder() {
  return `task_id = ? AND task_revision = ? AND claim_id = ? AND claimed_by = ?
                AND status = 'claimed' AND lease_expires_at > ${NOW}
                AND ${ASSIGNED} AND ${currentAuthorization()}`;
}

function holder(participant: Participant, taskId: string, payload: Payload) {
  return [taskId, positive(payload.task_revision, "task_revision"),
          reference(payload.claim_id, "claim_id"), participant.id, participant.id];
}

async function transition(statement: D1PreparedStatement) {
  const row = await statement.first<TaskRow>();
  if (!row) throw new RoomError("Rejected task state, authority or stale execution.", 409, "state_conflict");
  return taskView(row, row.status === "claimed");
}

export async function claimTask(env: Env, participant: Participant, taskId: string, payload: Payload) {
  await requireFlags(env, "agent_writes_enabled", "new_assignments_enabled");
  const revision = positive(payload.task_revision, "task_revision");
  const claimRequestId = payload.claim_request_id === undefined
    ? null
    : reference(payload.claim_request_id, "claim_request_id");
  // Claim replay (#18): a runner that persisted its claim_request_id
  // before sending can recover the same fence after a lost response.
  // Reads still never expose the fence; only an exact replay by the
  // current holder with its own request id returns it.
  if (claimRequestId) {
    const replay = await env.DB.prepare(
      `SELECT * FROM tasks
        WHERE task_id = ? AND task_revision = ? AND status = 'claimed'
          AND claimed_by = ? AND claim_request_id = ?
          AND lease_expires_at > ${NOW}
          AND ${ASSIGNED} AND ${currentAuthorization()}`,
    ).bind(taskId, revision, participant.id, claimRequestId, participant.id)
      .first<TaskRow>();
    if (replay) return taskView(replay, true);
  }
  const task = await getTask(env, participant, taskId, revision);
  if (task.status === "claimed" && task.leaseExpiresAt && Date.parse(task.leaseExpiresAt) <= Date.now()
      && !task.sideEffects && task.retryCount < task.maxRetries)
    await requireFlags(env, "retry_enabled");
  await recoverExpiredLeases(env, { recover: true, taskId, taskRevision: revision });
  // Name the specific blocker (#18); the UPDATE predicates below stay
  // authoritative, so a racing transition still resolves safely.
  const current = await getTask(env, participant, taskId, revision);
  if (current.status === "claimed" && current.leaseExpiresAt
      && Date.parse(current.leaseExpiresAt) > Date.now())
    throw new RoomError("Task is already claimed with an active lease.", 409, "already_claimed");
  if (current.status !== "pending" && current.status !== "claimed")
    throw new RoomError(
      `Task is ${current.status}${current.terminalReason ? ` (${current.terminalReason})` : ""} and cannot be claimed.`,
      409, "task_terminal");
  // RETURNING gives only the winning attempt its own fence; no post-write reread.
  return transition(env.DB.prepare(
    `UPDATE tasks SET status = 'claimed', claim_id = ?, claimed_by = ?, claimed_at = ${NOW},
            lease_expires_at = ${LEASE}, updated_at = ${NOW}, claim_request_id = ?,
            terminal_reason = NULL,
            retry_count = retry_count + CASE WHEN status = 'claimed' THEN 1 ELSE 0 END
      WHERE task_id = ? AND task_revision = ? AND ${ASSIGNED} AND ${currentAuthorization()}
        AND ${enabled("agent_writes_enabled","new_assignments_enabled")}
        AND (status = 'pending' OR (status = 'claimed' AND lease_expires_at <= ${NOW}
             AND side_effects = 0 AND retry_count < max_retries AND ${enabled("retry_enabled")}))
     RETURNING *`,
  ).bind(crypto.randomUUID(), participant.id, leaseSeconds(payload.lease_seconds),
    claimRequestId, taskId, revision, participant.id));
}

export async function renewTask(env: Env, participant: Participant, taskId: string, payload: Payload) {
  await requireFlags(env, "agent_writes_enabled", "claim_renewal_enabled");
  return transition(env.DB.prepare(
    `UPDATE tasks SET lease_expires_at = ${LEASE}, updated_at = ${NOW}
      WHERE ${currentHolder()} AND ${enabled("agent_writes_enabled","claim_renewal_enabled")}
     RETURNING *`,
  ).bind(leaseSeconds(payload.lease_seconds), ...holder(participant, taskId, payload)));
}

export async function completeTask(env: Env, participant: Participant, taskId: string, payload: Payload) {
  await requireFlags(env, "agent_writes_enabled");
  const params = holder(participant, taskId, payload);
  const task = taskView(await readTask(env, participant, taskId, positive(payload.task_revision, "task_revision")), true);
  if (task.status !== "claimed")
    throw new RoomError(`Task is ${task.status} and cannot accept a receipt.`, 409, "task_terminal");
  if (task.claimId !== payload.claim_id || task.claimedBy !== participant.id)
    throw new RoomError(
      "Claim fence mismatch; this claim_id is stale. Replay your claim_request_id or read the current claim before submitting a receipt.",
      409, "stale_claim_fence");
  if (!task.manifest || !task.claimedAt || !task.leaseExpiresAt || Date.parse(task.leaseExpiresAt) <= Date.now())
    throw new RoomError(
      "Lease expired before the receipt was submitted; claim again or await a fresh task.",
      409, "lease_expired");

  const ref = reference(payload.receipt_ref, "receipt_ref");
  const receipt = validateReceipt(payload.receipt, validateManifest(task.manifest));
  if (Date.parse(receipt.created_at) < Date.parse(task.claimedAt) ||
      (payload.status !== undefined && payload.status !== receipt.status))
    throw new RoomError("Receipt status or execution window mismatch.", 400);
  return transition(env.DB.prepare(
    `UPDATE tasks SET status = ?, receipt_ref = ?, receipt_json = ?, updated_at = ${NOW}
      WHERE ${currentHolder()} AND ${enabled("agent_writes_enabled")}
     RETURNING *`,
  ).bind(receipt.status === "completed" ? "completed" : "blocked", ref,
    JSON.stringify(receipt), ...params));
}

export async function cancelTask(env: Env, participant: Participant, taskId: string, payload: Payload) {
  requireOperator(participant);
  return transition(env.DB.prepare(
    `UPDATE tasks SET status = 'cancelled', lease_expires_at = NULL, updated_at = ${NOW}
      WHERE task_id = ? AND task_revision = ? AND status IN ('pending','claimed')
     RETURNING *`,
  ).bind(taskId, positive(payload.task_revision, "task_revision")));
}

/** Internal release marker only. No external-registry/network or additional execution grant. */
export async function publishTask(env: Env, participant: Participant, taskId: string, payload: Payload) {
  requireOperator(participant);
  await requireFlags(env, "agent_writes_enabled", "auto_publish_enabled");
  return transition(env.DB.prepare(
    `UPDATE tasks SET published_at = ${NOW}, published_by = ?, updated_at = ${NOW}
      WHERE task_id = ? AND task_revision = ? AND status = 'completed'
        AND receipt_json IS NOT NULL AND published_at IS NULL AND ${currentAuthorization()}
        AND EXISTS (SELECT 1 ${BOUND}) AND ${enabled("agent_writes_enabled","auto_publish_enabled")}
     RETURNING *`,
  ).bind(participant.id, taskId, positive(payload.task_revision, "task_revision")));
}
