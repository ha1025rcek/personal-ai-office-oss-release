/**
 * Task Pool step 3 (#353 / #355): the executable pool item —
 * atomic eligible claim, monotonic fencing and `actualExecutor`
 * separation.
 *
 * Steps 2a (`eligibility.ts`) and 2b (`manifest-v2.ts`) are pure
 * decision layers and call nothing. This module is the first one that
 * owns state: migration `0035` adds `pool_tasks`, server-side
 * `pool_executors` facts, per-work `pool_authorizations` and proxy
 * `pool_delegations`, and the routes below operate on them. The
 * approved assigned-task path (`tasks`, manifest v1), the approval
 * flow and the dispatcher are untouched: a pool item is not an
 * assigned task, has no manifest v1 approval and never enters
 * `delivery_outbox`.
 *
 * Design rules, all enforced inside a single statement:
 *
 * - **One atomic winner.** `claimPoolTask` decides with one
 *   `UPDATE ... WHERE ... RETURNING`. Every eligibility dimension the
 *   pool owns is part of that WHERE — assignment mode, reviewer
 *   separation, explicit authorization, verified roles, capabilities,
 *   availability, quota headroom, the per-executor and per-claimer
 *   concurrent-claim caps and the action approval profiles — so two
 *   racing claimers cannot both read "pending" and both win. A loser
 *   gets `409` with the reason the predicate refused it.
 *
 * - **Monotonic fencing.** A claim increments `fence_generation` and
 *   mints a new `claim_id` (the fence token). Every later heartbeat,
 *   completion, release or resolve presents both inside its own guarded
 *   `UPDATE`, so a stale claimer's write simply matches no row
 *   (`409 stale_fence`) instead of overwriting a live replacement.
 *
 * - **Unknown side effects never return to the pool.** A release or an
 *   expired lease returns work to `pending` only when the work itself
 *   declares `side_effects = 'none'` *and* the caller reports
 *   `side_effects: "none"`; anything else — `"unknown"`, a missing
 *   field, an unrecognised value — becomes `blocked(execution_unknown)`
 *   and can only be re-pooled by an explicit operator resolve.
 *
 * - **Proxy and executor are separate.** `claimed_by` is the caller;
 *   `actual_executor_id`, `account_pool` and `quota_group_id` come from
 *   the server-side executor record. Reviewer exclusion is decided on
 *   the executor identity and its shared account pool/quota group, not
 *   on the caller alone, and a proxy claim needs a live human-approved
 *   `delegation` approval.
 *
 * - **Fail closed.** `pool_claims_enabled` starts at 0: claim,
 *   heartbeat, complete and release answer `503 pool_disabled` until an
 *   operator turns it on. An unregistered executor, a missing or
 *   revoked authorization, an absent quota headroom report (the column
 *   defaults to 0) and an approval profile that is not `autonomous` all
 *   refuse the claim rather than assuming permission.
 */
import { RoomError } from "./errors.js";
import {
  isCalendarTimestamp,
  isPositiveIntegerValue,
  MANIFEST_V2_QUOTA_SOURCES,
  MANIFEST_V2_QUOTA_STATUSES,
  MANIFEST_V2_QUOTA_WINDOWS,
  POOL_IDENTITY_PATTERNS,
} from "./manifest-v2.js";
import { enabled } from "./tasks.js";
import {
  evaluateEligibility,
  type ApprovalProfile,
  type AssignmentMode,
} from "./eligibility.js";
import type { Env, Participant } from "./types.js";

/** Same database-clock spelling the rest of the worker uses. */
const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
const MAX_LEASE_SECONDS = 86_400;
const WORK_KEY = /^[a-z0-9][a-z0-9._-]{0,63}(:[a-z0-9][a-z0-9._-]{0,63})+$/;
const ACTION_KEY = /^[a-z][a-z0-9_]{0,63}$/;
const ROLE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const ASSIGNMENT_MODES = ["open", "preferred", "assigned"];
const APPROVAL_PROFILES = ["autonomous", "card_required", "unverified", "unavailable"];

export interface PoolTaskRow {
  work_key: string;
  revision: number;
  status: string;
  assignment_mode: string;
  assigned_participant_id: string | null;
  preferred_until: string | null;
  preferred_participant_ids: string;
  eligible_roles: string;
  required_capabilities: string;
  required_actions: string;
  author_id: string | null;
  excluded_participant_ids: string;
  excluded_actual_executors: string;
  excluded_account_pools: string;
  excluded_quota_groups: string;
  max_concurrent_claims: number | null;
  max_retries: number;
  retry_count: number;
  side_effects: string;
  claim_id: string | null;
  fence_generation: number;
  claimed_by: string | null;
  actual_executor_id: string | null;
  account_pool: string | null;
  quota_group_id: string | null;
  executor_provider: string | null;
  executor_model: string | null;
  proxy_claim: number;
  delegation_ref: string | null;
  quota_snapshot_refs: string | null;
  claim_request_id: string | null;
  claimed_at: string | null;
  lease_expires_at: string | null;
  expires_at: string | null;
  terminal_reason: string | null;
  created_at: string;
  updated_at: string;
}

interface PoolExecutorRow {
  actual_executor_id: string;
  participant_id: string;
  provider: string;
  model: string | null;
  account_pool: string;
  quota_group_id: string;
  roles: string;
  capabilities: string;
  approval_profiles: string;
  available: number;
  quota_headroom: number;
  max_concurrent_claims: number | null;
  registry_revision: number;
}

type Payload = Record<string, unknown>;

/* ------------------------------------------------------------------ *
 * Input rules (operator registration)
 * ------------------------------------------------------------------ */

function requireOperator(participant: Participant): void {
  if (participant.kind !== "human" || !participant.isAdmin) {
    throw new RoomError("Human administrator required.", 403, "operator_required");
  }
}

function unknownFields(payload: Payload, allowed: readonly string[], scope: string): void {
  const extra = Object.keys(payload).filter(key => !(allowed as readonly string[]).includes(key));
  if (extra.length) {
    throw new RoomError(`Unsupported ${scope} field: ${extra.join(", ")}.`, 400, "unsupported_field");
  }
}

function identity(value: unknown, field: string, pattern: RegExp): string {
  if (typeof value !== "string" || !pattern.test(value) ||
      POOL_IDENTITY_PATTERNS.secretShaped.test(value)) {
    throw new RoomError(`Invalid ${field}.`, 400, `invalid_${field}`);
  }
  return value;
}

function reference(value: unknown, field: string): string {
  if (typeof value !== "string" || !value || value !== value.trim() ||
      value.length > 2048 || /[\x00-\x1f\x7f]/.test(value)) {
    throw new RoomError(`Invalid ${field}.`, 400, `invalid_${field}`);
  }
  return value;
}

function positive(value: unknown, field: string): number {
  if (!isPositiveIntegerValue(value)) {
    throw new RoomError(`${field} must be a positive integer.`, 400, `invalid_${field}`);
  }
  return value;
}

/** ISO-8601 instant, normalised to the database spelling of `NOW`. */
function instant(value: unknown, field: string): string {
  if (!isCalendarTimestamp(value)) {
    throw new RoomError(`${field} must be an ISO-8601 instant.`, 400, `invalid_${field}`);
  }
  return new Date(value).toISOString();
}

function stringList(value: unknown, field: string, pattern: RegExp): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 64) {
    throw new RoomError(`${field} must be an array of at most 64 ids.`, 400, `invalid_${field}`);
  }
  const out: string[] = [];
  for (const item of value) {
    const id = identity(item, field, pattern);
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

function approvalProfiles(value: unknown): Record<string, string> {
  if (value === undefined) return {};
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new RoomError("approval_profiles must be an object.", 400, "invalid_approval_profiles");
  }
  const out: Record<string, string> = {};
  for (const [action, profile] of Object.entries(value as Record<string, unknown>)) {
    if (!ACTION_KEY.test(action)) {
      throw new RoomError("Invalid action key in approval_profiles.", 400, "invalid_approval_profiles");
    }
    if (typeof profile !== "string" || !APPROVAL_PROFILES.includes(profile)) {
      throw new RoomError(
        `approval_profiles.${action} must be one of: ${APPROVAL_PROFILES.join(", ")}.`,
        400, "invalid_approval_profiles",
      );
    }
    out[action] = profile;
  }
  return out;
}

function bool(value: unknown, field: string, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") {
    throw new RoomError(`${field} must be true or false.`, 400, `invalid_${field}`);
  }
  return value;
}

function jsonArray(value: string): string[] {
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

function jsonObject(value: string): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(value);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, string>)
      : {};
  } catch {
    return {};
  }
}

async function liveParticipant(env: Env, id: unknown, field: string, kind?: string) {
  const value = reference(id, field);
  const row = await env.DB.prepare(
    `SELECT id, kind FROM participants WHERE id = ? AND deleted_at IS NULL`,
  ).bind(value).first<{ id: string; kind: string }>();
  if (!row || (kind !== undefined && row.kind !== kind)) {
    throw new RoomError(`Unknown ${field}: ${value}.`, 400, `unknown_${field}`);
  }
  return row;
}

/* ------------------------------------------------------------------ *
 * Views
 * ------------------------------------------------------------------ */

function poolView(row: PoolTaskRow, includeFence = false) {
  return {
    workKey: row.work_key,
    revision: row.revision,
    status: row.status,
    assignmentMode: row.assignment_mode,
    assignedParticipantId: row.assigned_participant_id,
    preferredUntil: row.preferred_until,
    preferredParticipantIds: jsonArray(row.preferred_participant_ids),
    eligibleRoles: jsonArray(row.eligible_roles),
    requiredCapabilities: jsonArray(row.required_capabilities),
    requiredActions: jsonArray(row.required_actions),
    authorId: row.author_id,
    excluded: {
      participantIds: jsonArray(row.excluded_participant_ids),
      actualExecutors: jsonArray(row.excluded_actual_executors),
      accountPools: jsonArray(row.excluded_account_pools),
      quotaGroups: jsonArray(row.excluded_quota_groups),
    },
    maxConcurrentClaims: row.max_concurrent_claims,
    maxRetries: row.max_retries,
    retryCount: row.retry_count,
    sideEffects: row.side_effects,
    fenceGeneration: row.fence_generation,
    // Never expose a live fence to a reader: only the winner of the claim
    // (or an exact replay by its holder) learns it, as in the v1 path.
    claimId: includeFence ? row.claim_id : null,
    claimedBy: row.claimed_by,
    actualExecutor: row.actual_executor_id === null ? null : {
      actualExecutorId: row.actual_executor_id,
      provider: row.executor_provider,
      model: row.executor_model,
      accountPool: row.account_pool,
      quotaGroupId: row.quota_group_id,
    },
    proxyClaim: row.proxy_claim === 1,
    delegationRef: row.delegation_ref,
    // Window snapshots the claim relied on (audit); null before a claim.
    quotaSnapshotRefs: row.quota_snapshot_refs === null
      ? null : JSON.parse(row.quota_snapshot_refs),
    claimedAt: row.claimed_at,
    leaseExpiresAt: row.lease_expires_at,
    expiresAt: row.expires_at,
    terminalReason: row.terminal_reason,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/* ------------------------------------------------------------------ *
 * Operator registration: work, executor facts, authorization, delegation
 * ------------------------------------------------------------------ */

const TASK_FIELDS = [
  "work_key", "revision", "assignment_mode", "assigned_participant_id",
  "preferred_participant_ids", "preferred_until", "eligible_roles",
  "required_capabilities", "required_actions", "author_participant_id",
  "max_concurrent_claims", "max_retries", "side_effects", "expires_at",
] as const;

/**
 * Register one pool work revision. Registration creates no claim, no
 * approval and no delivery: it only makes the item offerable. Reviewer
 * separation starts here — the author's participant id and every
 * executor identity that participant owns are excluded, so the work
 * cannot be claimed by the identity that wrote it.
 */
export async function registerPoolTask(env: Env, participant: Participant, payload: Payload) {
  requireOperator(participant);
  unknownFields(payload, TASK_FIELDS, "pool task");

  const workKey = identity(payload.work_key, "work_key", WORK_KEY);
  const revision = positive(payload.revision, "revision");
  const mode = payload.assignment_mode ?? "open";
  if (typeof mode !== "string" || !ASSIGNMENT_MODES.includes(mode)) {
    throw new RoomError(`assignment_mode must be one of: ${ASSIGNMENT_MODES.join(", ")}.`, 400, "invalid_assignment_mode");
  }
  const sideEffects = payload.side_effects ?? "none";
  if (sideEffects !== "none" && sideEffects !== "declared") {
    throw new RoomError("side_effects must be none or declared.", 400, "invalid_side_effects");
  }
  const retries = payload.max_retries === undefined ? 0 : payload.max_retries;
  if (typeof retries !== "number" || !Number.isSafeInteger(retries) || retries < 0 || retries > 10) {
    throw new RoomError("max_retries must be an integer from 0 through 10.", 400, "invalid_max_retries");
  }
  let cap: number | null = null;
  if (payload.max_concurrent_claims !== undefined && payload.max_concurrent_claims !== null) {
    cap = positive(payload.max_concurrent_claims, "max_concurrent_claims");
  }
  const expiresAt = payload.expires_at === undefined ? null : instant(payload.expires_at, "expires_at");
  const preferredIds = stringList(payload.preferred_participant_ids,
    "preferred_participant_ids", POOL_IDENTITY_PATTERNS.participantId);
  const roles = stringList(payload.eligible_roles, "eligible_roles", ROLE);
  const capabilities = stringList(payload.required_capabilities, "required_capabilities", ROLE);
  const actions = stringList(payload.required_actions, "required_actions", ACTION_KEY);

  let assignedId: string | null = null;
  let preferredUntil: string | null = null;
  if (mode === "assigned") {
    if (payload.assigned_participant_id === undefined) {
      throw new RoomError("assigned mode needs assigned_participant_id.", 400, "assigned_participant_missing");
    }
    assignedId = (await liveParticipant(env, payload.assigned_participant_id,
      "assigned_participant_id", "agent")).id;
  } else if (mode === "preferred") {
    if (preferredIds.length === 0) {
      throw new RoomError("preferred mode needs preferred_participant_ids.", 400, "preferred_participants_missing");
    }
    if (payload.preferred_until === undefined) {
      throw new RoomError("preferred mode needs preferred_until.", 400, "preferred_until_missing");
    }
    preferredUntil = instant(payload.preferred_until, "preferred_until");
    for (const id of preferredIds) await liveParticipant(env, id, "preferred_participant_ids", "agent");
  }

  // Author expansion: the writer and every executor identity it runs on
  // are excluded from claiming (reviewer separation, not just the name).
  const excludedParticipants = new Set<string>();
  const excludedExecutors = new Set<string>();
  const excludedPools = new Set<string>();
  const excludedGroups = new Set<string>();
  let authorId: string | null = null;
  if (payload.author_participant_id !== undefined) {
    authorId = (await liveParticipant(env, payload.author_participant_id, "author_participant_id")).id;
    excludedParticipants.add(authorId);
    const { results } = await env.DB.prepare(
      `SELECT actual_executor_id, account_pool, quota_group_id FROM pool_executors
        WHERE participant_id = ?`,
    ).bind(authorId).all<{ actual_executor_id: string; account_pool: string; quota_group_id: string }>();
    for (const row of results) {
      excludedExecutors.add(row.actual_executor_id);
      excludedPools.add(row.account_pool);
      excludedGroups.add(row.quota_group_id);
    }
  }

  const values = {
    assignment_mode: mode,
    assigned_participant_id: assignedId,
    preferred_until: preferredUntil,
    preferred_participant_ids: JSON.stringify(preferredIds),
    eligible_roles: JSON.stringify(roles),
    required_capabilities: JSON.stringify(capabilities),
    required_actions: JSON.stringify(actions),
    author_id: authorId,
    excluded_participant_ids: JSON.stringify([...excludedParticipants]),
    excluded_actual_executors: JSON.stringify([...excludedExecutors]),
    excluded_account_pools: JSON.stringify([...excludedPools]),
    excluded_quota_groups: JSON.stringify([...excludedGroups]),
    max_concurrent_claims: cap,
    max_retries: retries,
    side_effects: sideEffects,
    expires_at: expiresAt,
  };
  const created = await env.DB.prepare(
    `INSERT INTO pool_tasks (work_key, revision, assignment_mode, assigned_participant_id,
          preferred_until, preferred_participant_ids, eligible_roles, required_capabilities,
          required_actions, author_id, excluded_participant_ids, excluded_actual_executors,
          excluded_account_pools, excluded_quota_groups, max_concurrent_claims, max_retries,
          side_effects, expires_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)
     ON CONFLICT(work_key, revision) DO NOTHING
     RETURNING *`,
  ).bind(workKey, revision, values.assignment_mode, values.assigned_participant_id,
    values.preferred_until, values.preferred_participant_ids, values.eligible_roles,
    values.required_capabilities, values.required_actions, values.author_id,
    values.excluded_participant_ids, values.excluded_actual_executors,
    values.excluded_account_pools, values.excluded_quota_groups,
    values.max_concurrent_claims, values.max_retries, values.side_effects,
    values.expires_at).first<PoolTaskRow>();
  if (created) return poolView(created);

  // Idempotent re-registration of the exact same revision is a repeat,
  // not a conflict; anything else would silently rewrite offer terms.
  const existing = await env.DB.prepare(
    `SELECT * FROM pool_tasks WHERE work_key = ? AND revision = ?`,
  ).bind(workKey, revision).first<PoolTaskRow>();
  if (existing) {
    const same = existing.assignment_mode === values.assignment_mode
      && existing.assigned_participant_id === values.assigned_participant_id
      && existing.preferred_until === values.preferred_until
      && existing.preferred_participant_ids === values.preferred_participant_ids
      && existing.eligible_roles === values.eligible_roles
      && existing.required_capabilities === values.required_capabilities
      && existing.required_actions === values.required_actions
      && existing.author_id === values.author_id
      && existing.max_concurrent_claims === values.max_concurrent_claims
      && existing.max_retries === values.max_retries
      && existing.side_effects === values.side_effects
      && existing.expires_at === values.expires_at;
    if (same) return poolView(existing);
    throw new RoomError(
      `Pool work ${workKey} revision ${revision} already exists with different terms.`,
      409, "pool_revision_conflict",
    );
  }
  throw new RoomError("Pool registration conflicted; read the current state and retry.", 409, "pool_registration_conflict");
}

const EXECUTOR_FIELDS = [
  "actual_executor_id", "participant_id", "provider", "model", "account_pool",
  "quota_group_id", "roles", "capabilities", "approval_profiles", "available",
  "quota_headroom", "max_concurrent_claims", "registry_revision",
] as const;

/**
 * Register the server-side facts a claim reads. The claim request never
 * supplies these, so an executor that is not registered here (or whose
 * `quota_headroom` is not explicitly true) cannot claim.
 */
export async function registerPoolExecutor(env: Env, participant: Participant, payload: Payload) {
  requireOperator(participant);
  unknownFields(payload, EXECUTOR_FIELDS, "pool executor");
  const executorId = identity(payload.actual_executor_id, "actual_executor_id",
    POOL_IDENTITY_PATTERNS.quotaGroupId);
  const owner = await liveParticipant(env, payload.participant_id, "participant_id", "agent");
  const provider = identity(payload.provider, "provider", POOL_IDENTITY_PATTERNS.provider);
  const model = payload.model === undefined || payload.model === null
    ? null : identity(payload.model, "model", POOL_IDENTITY_PATTERNS.accountAlias);
  const accountPool = identity(payload.account_pool, "account_pool", POOL_IDENTITY_PATTERNS.accountAlias);
  const quotaGroup = identity(payload.quota_group_id, "quota_group_id", POOL_IDENTITY_PATTERNS.quotaGroupId);
  const roles = stringList(payload.roles, "roles", ROLE);
  const capabilities = stringList(payload.capabilities, "capabilities", ROLE);
  const profiles = approvalProfiles(payload.approval_profiles);
  const available = bool(payload.available, "available", true);
  // Fail closed: no headroom report means no headroom.
  const headroom = bool(payload.quota_headroom, "quota_headroom", false);
  let cap: number | null = null;
  if (payload.max_concurrent_claims !== undefined && payload.max_concurrent_claims !== null) {
    cap = positive(payload.max_concurrent_claims, "max_concurrent_claims");
  }
  const registryRevision = positive(payload.registry_revision, "registry_revision");

  const row = await env.DB.prepare(
    `INSERT INTO pool_executors (actual_executor_id, participant_id, provider, model,
          account_pool, quota_group_id, roles, capabilities, approval_profiles,
          available, quota_headroom, max_concurrent_claims, registry_revision)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
     ON CONFLICT(actual_executor_id) DO UPDATE SET
       participant_id = excluded.participant_id,
       provider = excluded.provider,
       model = excluded.model,
       account_pool = excluded.account_pool,
       quota_group_id = excluded.quota_group_id,
       roles = excluded.roles,
       capabilities = excluded.capabilities,
       approval_profiles = excluded.approval_profiles,
       available = excluded.available,
       quota_headroom = excluded.quota_headroom,
       max_concurrent_claims = excluded.max_concurrent_claims,
       registry_revision = excluded.registry_revision,
       updated_at = ${NOW}
     WHERE excluded.registry_revision >= pool_executors.registry_revision
     RETURNING *`,
  ).bind(executorId, owner.id, provider, model, accountPool, quotaGroup,
    JSON.stringify(roles), JSON.stringify(capabilities), JSON.stringify(profiles),
    available ? 1 : 0, headroom ? 1 : 0, cap, registryRevision).first<PoolExecutorRow>();
  if (!row) {
    throw new RoomError(
      `Executor ${executorId} is already registered at a newer registry revision.`,
      409, "stale_registry_revision",
    );
  }
  return executorView(row);
}

function executorView(row: PoolExecutorRow) {
  return {
    actualExecutorId: row.actual_executor_id,
    participantId: row.participant_id,
    provider: row.provider,
    model: row.model,
    accountPool: row.account_pool,
    quotaGroupId: row.quota_group_id,
    roles: jsonArray(row.roles),
    capabilities: jsonArray(row.capabilities),
    approvalProfiles: jsonObject(row.approval_profiles),
    available: row.available === 1,
    quotaHeadroom: row.quota_headroom === 1,
    maxConcurrentClaims: row.max_concurrent_claims,
    registryRevision: row.registry_revision,
  };
}

/* ------------------------------------------------------------------ *
 * Multi-window quota (#389): server policy + per-group snapshots
 * ------------------------------------------------------------------ */

const QUOTA_POLICY_FIELDS = ["provider", "required_windows", "ttl_seconds"] as const;
const QUOTA_SNAPSHOT_FIELDS = [
  "quota_group_id", "window", "status", "remaining_fraction",
  "reset_at", "observed_at", "snapshot_id", "source",
] as const;
/** Clock-skew allowance for a snapshot observed slightly ahead of us. */
const QUOTA_SKEW_SECONDS = 300;

interface PoolQuotaPolicyRow {
  provider: string;
  required_windows: string;
  ttl_seconds: number;
}

interface PoolQuotaSnapshotRow {
  quota_group_id: string;
  window: string;
  status: string;
  remaining_fraction: number | null;
  reset_at: string | null;
  observed_at: string;
  snapshot_id: string;
  source: string;
}

/**
 * Register which quota windows bind one provider and how fresh a
 * snapshot must be. This is server policy: a claim request or an
 * executor record can never shrink the required set, so reporting
 * only the window that still has headroom cannot open a claim.
 */
export async function registerPoolQuotaPolicy(env: Env, participant: Participant, payload: Payload) {
  requireOperator(participant);
  unknownFields(payload, QUOTA_POLICY_FIELDS, "pool quota policy");
  const provider = identity(payload.provider, "provider", POOL_IDENTITY_PATTERNS.provider);
  if (!Array.isArray(payload.required_windows) || payload.required_windows.length === 0) {
    throw new RoomError(
      "required_windows must be a non-empty array.", 400, "invalid_required_windows");
  }
  const windows: string[] = [];
  for (const window of payload.required_windows) {
    if (typeof window !== "string"
        || !(MANIFEST_V2_QUOTA_WINDOWS as readonly string[]).includes(window)
        || windows.includes(window)) {
      throw new RoomError(
        `required_windows must list distinct windows of: ${MANIFEST_V2_QUOTA_WINDOWS.join(", ")}.`,
        400, "invalid_required_windows");
    }
    windows.push(window);
  }
  const ttl = positive(payload.ttl_seconds, "ttl_seconds");
  if (ttl > 604_800) {
    throw new RoomError("ttl_seconds must not exceed 7 days.", 400, "invalid_ttl_seconds");
  }
  const row = await env.DB.prepare(
    `INSERT INTO pool_quota_policies (provider, required_windows, ttl_seconds)
     VALUES (?1, ?2, ?3)
     ON CONFLICT(provider) DO UPDATE SET
       required_windows = excluded.required_windows,
       ttl_seconds = excluded.ttl_seconds,
       updated_at = ${NOW}
     RETURNING *`,
  ).bind(provider, JSON.stringify(windows), ttl).first<PoolQuotaPolicyRow>();
  return {
    provider: row!.provider,
    requiredWindows: jsonArray(row!.required_windows),
    ttlSeconds: row!.ttl_seconds,
  };
}

/**
 * Record one server-side quota observation for a shared group and
 * window. The same row serves every executor in the group, so shared
 * capacity is counted once. A stale observation can never overwrite a
 * fresher one, and one snapshot id can never describe two groups or
 * windows. `unknown`/`unsupported` carry no fraction: absence of
 * evidence is recorded as such, never as free capacity.
 */
export async function registerPoolQuotaSnapshot(env: Env, participant: Participant, payload: Payload) {
  requireOperator(participant);
  unknownFields(payload, QUOTA_SNAPSHOT_FIELDS, "pool quota snapshot");
  const group = identity(payload.quota_group_id, "quota_group_id",
    POOL_IDENTITY_PATTERNS.quotaGroupId);
  const window = payload.window;
  if (typeof window !== "string"
      || !(MANIFEST_V2_QUOTA_WINDOWS as readonly string[]).includes(window)) {
    throw new RoomError(
      `window must be one of: ${MANIFEST_V2_QUOTA_WINDOWS.join(", ")}.`,
      400, "invalid_window");
  }
  const status = payload.status;
  if (typeof status !== "string"
      || !(MANIFEST_V2_QUOTA_STATUSES as readonly string[]).includes(status)) {
    throw new RoomError(
      `status must be one of: ${MANIFEST_V2_QUOTA_STATUSES.join(", ")}.`,
      400, "invalid_status");
  }
  if (status === "stale") {
    // Staleness is derived from observed_at against the policy TTL at
    // claim time; it is never a stored observation.
    throw new RoomError(
      "status stale is derived, not stored; record the observation itself.",
      400, "invalid_status");
  }
  const source = payload.source;
  if (typeof source !== "string"
      || !(MANIFEST_V2_QUOTA_SOURCES as readonly string[]).includes(source)) {
    throw new RoomError(
      `source must be one of: ${MANIFEST_V2_QUOTA_SOURCES.join(", ")}.`,
      400, "invalid_source");
  }
  let fraction: number | null = null;
  if (payload.remaining_fraction !== undefined && payload.remaining_fraction !== null) {
    const value = payload.remaining_fraction;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
      throw new RoomError(
        "remaining_fraction must be a number from 0 through 1.",
        400, "invalid_remaining_fraction");
    }
    fraction = value;
  }
  // Fold the manifest-v2 verdicts into what may be stored: `ok` needs
  // positive headroom, `exhausted` is exactly zero with a reset, and
  // unknown/unsupported must not invent a fraction.
  if (status === "ok" && (fraction === null || fraction <= 0)) {
    throw new RoomError(
      "An ok snapshot needs remaining_fraction above 0; record zero as exhausted.",
      400, "invalid_remaining_fraction");
  }
  if (status === "exhausted" && fraction !== null && fraction !== 0) {
    throw new RoomError(
      "An exhausted snapshot has remaining_fraction 0.", 400, "invalid_remaining_fraction");
  }
  if ((status === "unknown" || status === "unsupported") && fraction !== null) {
    throw new RoomError(
      `A ${status} snapshot must not carry remaining_fraction.`,
      400, "invalid_remaining_fraction");
  }
  const resetAt = payload.reset_at === undefined || payload.reset_at === null
    ? null : instant(payload.reset_at, "reset_at");
  if (status === "exhausted" && resetAt === null) {
    throw new RoomError(
      "An exhausted snapshot needs reset_at.", 400, "invalid_reset_at");
  }
  const observedAt = instant(payload.observed_at, "observed_at");
  if (Date.parse(observedAt) > Date.now() + QUOTA_SKEW_SECONDS * 1000) {
    throw new RoomError(
      "observed_at is in the future.", 400, "invalid_observed_at");
  }
  const snapshotId = identity(payload.snapshot_id, "snapshot_id",
    POOL_IDENTITY_PATTERNS.quotaGroupId);
  let row: PoolQuotaSnapshotRow | null;
  try {
    row = await env.DB.prepare(
      `INSERT INTO pool_quota_snapshots
         (quota_group_id, window, status, remaining_fraction, reset_at,
          observed_at, snapshot_id, source)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
       ON CONFLICT(quota_group_id, window) DO UPDATE SET
         status = excluded.status,
         remaining_fraction = excluded.remaining_fraction,
         reset_at = excluded.reset_at,
         observed_at = excluded.observed_at,
         snapshot_id = excluded.snapshot_id,
         source = excluded.source,
         updated_at = ${NOW}
       WHERE excluded.observed_at >= pool_quota_snapshots.observed_at
       RETURNING *`,
    ).bind(group, window, status, fraction, resetAt, observedAt,
      snapshotId, source).first<PoolQuotaSnapshotRow>();
  } catch (error) {
    // Only a snapshot id reused by another group or window is the
    // caller's mistake (the unique index on snapshot_id). Every other
    // database failure must surface as 500 instead of masquerading as
    // a conflict the caller could "fix" by retrying a new id.
    const message = error instanceof Error ? error.message : String(error);
    if (/UNIQUE constraint failed:[^\n]*snapshot_id/.test(message)) {
      throw new RoomError(
        `Snapshot ${snapshotId} already describes another group or window.`,
        409, "quota_snapshot_id_conflict");
    }
    throw error;
  }
  if (!row) {
    throw new RoomError(
      "A fresher snapshot already covers this group and window.",
      409, "stale_quota_snapshot");
  }
  return {
    quotaGroupId: row.quota_group_id,
    window: row.window,
    status: row.status,
    remainingFraction: row.remaining_fraction,
    resetAt: row.reset_at,
    observedAt: row.observed_at,
    snapshotId: row.snapshot_id,
    source: row.source,
  };
}

const AUTHORIZATION_FIELDS = ["work_key", "participant_id", "authorized", "policy_ref"] as const;

/**
 * Grant or revoke one participant's server-side authority for one work
 * key. A claim request can never create this row, so an unapproved
 * participant is `not_authorized` even with a valid token.
 */
export async function grantPoolAuthorization(env: Env, participant: Participant, payload: Payload) {
  requireOperator(participant);
  unknownFields(payload, AUTHORIZATION_FIELDS, "pool authorization");
  const workKey = identity(payload.work_key, "work_key", WORK_KEY);
  const target = await liveParticipant(env, payload.participant_id, "participant_id");
  if (typeof payload.authorized !== "boolean") {
    throw new RoomError("authorized must be true or false.", 400, "invalid_authorized");
  }
  const policyRef = reference(payload.policy_ref, "policy_ref");
  const row = await env.DB.prepare(
    `INSERT INTO pool_authorizations (work_key, participant_id, authorized, policy_ref,
          granted_by, revoked_at)
     VALUES (?1, ?2, ?3, ?4, ?5, CASE WHEN ?3 = 1 THEN NULL ELSE ${NOW} END)
     ON CONFLICT(work_key, participant_id) DO UPDATE SET
       authorized = excluded.authorized,
       policy_ref = excluded.policy_ref,
       granted_by = excluded.granted_by,
       revoked_at = excluded.revoked_at,
       updated_at = ${NOW}
     RETURNING *`,
  ).bind(workKey, target.id, payload.authorized ? 1 : 0, policyRef, participant.id)
    .first<{ work_key: string; participant_id: string; authorized: number; policy_ref: string; revoked_at: string | null }>();
  return {
    workKey: row!.work_key,
    participantId: row!.participant_id,
    authorized: row!.authorized === 1,
    policyRef: row!.policy_ref,
    revokedAt: row!.revoked_at,
  };
}

const DELEGATION_FIELDS = ["approval_ref", "proxy_participant_id", "actual_executor_id", "work_key"] as const;

/**
 * Bind a proxy participant to an executor it does not own, under a human
 * admin's approved `delegation` approval. The claim predicate re-checks
 * the approval and this row's liveness on every claim, so revoking
 * either one closes the path without touching existing claims.
 */
export async function grantPoolDelegation(env: Env, participant: Participant, payload: Payload) {
  requireOperator(participant);
  unknownFields(payload, DELEGATION_FIELDS, "pool delegation");
  const approvalRef = reference(payload.approval_ref, "approval_ref");
  const approval = await env.DB.prepare(
    `SELECT a.id, a.kind, a.status, a.payload, a.decided_by,
            EXISTS (SELECT 1 FROM participants h WHERE h.id = a.decided_by
                     AND h.kind = 'human' AND h.is_admin = 1 AND h.deleted_at IS NULL) AS human_admin
       FROM approvals a WHERE a.id = ?`,
  ).bind(approvalRef).first<{
    id: string; kind: string; status: string; payload: string;
    decided_by: string | null; human_admin: number;
  }>();
  if (!approval) throw new RoomError("No such approval.", 404, "approval_not_found");
  if (approval.kind !== "delegation" || approval.status !== "approved" || approval.human_admin !== 1) {
    throw new RoomError(
      "A delegation needs an approved `delegation` approval decided by a human administrator.",
      403, "delegation_not_approved",
    );
  }
  let terms: Payload;
  try {
    const parsed: unknown = JSON.parse(approval.payload);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("shape");
    terms = parsed as Payload;
  } catch {
    throw new RoomError("Approval payload is not a delegation object.", 409, "delegation_approval_invalid");
  }
  const approvedProxy = reference(terms.proxy_participant_id, "proxy_participant_id");
  const approvedExecutor = reference(terms.actual_executor_id, "actual_executor_id");
  const approvedWorkKey = terms.work_key === undefined || terms.work_key === null
    ? null : identity(terms.work_key, "work_key", WORK_KEY);
  const approvedUntil = instant(terms.expires_at, "expires_at");

  if (payload.proxy_participant_id !== undefined
      && payload.proxy_participant_id !== approvedProxy) {
    throw new RoomError("Delegation does not match the approved proxy.", 409, "delegation_approval_mismatch");
  }
  if (payload.actual_executor_id !== undefined
      && payload.actual_executor_id !== approvedExecutor) {
    throw new RoomError("Delegation does not match the approved executor.", 409, "delegation_approval_mismatch");
  }
  if (payload.work_key !== undefined
      && (payload.work_key === null ? null : payload.work_key) !== approvedWorkKey) {
    throw new RoomError("Delegation does not match the approved work key.", 409, "delegation_approval_mismatch");
  }
  if (Date.parse(approvedUntil) <= Date.now()) {
    throw new RoomError("Delegation approval has expired.", 409, "delegation_expired");
  }
  const proxy = await liveParticipant(env, approvedProxy, "proxy_participant_id");
  const executor = await env.DB.prepare(
    `SELECT actual_executor_id, participant_id FROM pool_executors WHERE actual_executor_id = ?`,
  ).bind(approvedExecutor).first<{ actual_executor_id: string; participant_id: string }>();
  if (!executor) throw new RoomError("Unknown executor.", 404, "executor_unknown");
  if (executor.participant_id === proxy.id) {
    throw new RoomError(
      "That executor belongs to the proxy; a direct claim needs no delegation.",
      400, "delegation_not_needed",
    );
  }
  const row = await env.DB.prepare(
    `INSERT INTO pool_delegations (id, proxy_participant_id, actual_executor_id, work_key,
          approval_ref, granted_by, expires_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
     RETURNING *`,
  ).bind(crypto.randomUUID(), proxy.id, executor.actual_executor_id, approvedWorkKey,
    approval.id, participant.id, approvedUntil).first<{
      id: string; proxy_participant_id: string; actual_executor_id: string;
      work_key: string | null; approval_ref: string; expires_at: string; revoked_at: string | null;
    }>();
  return {
    id: row!.id,
    proxyParticipantId: row!.proxy_participant_id,
    actualExecutorId: row!.actual_executor_id,
    workKey: row!.work_key,
    approvalRef: row!.approval_ref,
    expiresAt: row!.expires_at,
    revokedAt: row!.revoked_at,
  };
}

export async function revokePoolDelegation(env: Env, participant: Participant, id: string) {
  requireOperator(participant);
  const row = await env.DB.prepare(
    `UPDATE pool_delegations SET revoked_at = COALESCE(revoked_at, ${NOW})
      WHERE id = ? RETURNING *`,
  ).bind(reference(id, "delegation_id")).first<{ id: string; revoked_at: string | null }>();
  if (!row) throw new RoomError("No such delegation.", 404, "delegation_not_found");
  return { id: row.id, revokedAt: row.revoked_at };
}

/* ------------------------------------------------------------------ *
 * Reads
 * ------------------------------------------------------------------ */

function isOperator(participant: Participant): boolean {
  return participant.kind === "human" && participant.isAdmin;
}

export async function listPoolTasks(env: Env, participant: Participant) {
  await recoverPoolLeases(env);
  const { results } = await env.DB.prepare(
    `SELECT * FROM pool_tasks
      WHERE ?1 = 1 OR status IN ('pending','claimed') OR claimed_by = ?2
      ORDER BY created_at DESC, work_key, revision DESC LIMIT 200`,
  ).bind(isOperator(participant) ? 1 : 0, participant.id).all<PoolTaskRow>();
  return results.map(row => poolView(row));
}

async function readPoolTask(env: Env, workKey: string, revision?: number) {
  const row = revision === undefined
    ? await env.DB.prepare(
      `SELECT * FROM pool_tasks WHERE work_key = ? ORDER BY revision DESC LIMIT 1`,
    ).bind(workKey).first<PoolTaskRow>()
    : await env.DB.prepare(
      `SELECT * FROM pool_tasks WHERE work_key = ? AND revision = ?`,
    ).bind(workKey, revision).first<PoolTaskRow>();
  return row ?? null;
}

export async function getPoolTask(
  env: Env, participant: Participant, workKey: string, revision?: number,
) {
  await recoverPoolLeases(env);
  const row = await readPoolTask(env, reference(workKey, "work_key"), revision);
  if (!row) throw new RoomError("Pool work not found.", 404, "work_not_found");
  const visible = isOperator(participant) || row.status === "pending" || row.status === "claimed"
    || row.claimed_by === participant.id;
  if (!visible) throw new RoomError("Pool work not found.", 404, "work_not_found");
  return poolView(row);
}

/* ------------------------------------------------------------------ *
 * Lease recovery
 * ------------------------------------------------------------------ */

/**
 * SET fragment that appends the current claimer/executor identity to an
 * exclusion list. With `keepCondition`, the list is left untouched when
 * that condition holds (a clean re-pool keeps the retry open to the same
 * identity). All right-hand sides see the pre-UPDATE row, so these are
 * safe next to the assignments that clear the claim below.
 */
function pushExclusion(column: string, value: string, keepCondition?: string): string {
  const appended = `COALESCE((SELECT json_group_array(v) FROM (
        SELECT value AS v FROM json_each(pool_tasks.${column})
        UNION SELECT ${value} WHERE ${value} IS NOT NULL)), '[]')`;
  const expr = keepCondition === undefined
    ? appended
    : `CASE WHEN ${keepCondition} THEN pool_tasks.${column} ELSE ${appended} END`;
  return `${column} = ${expr}`;
}

const CLEARED_CLAIM = `claim_id = NULL, claimed_by = NULL, actual_executor_id = NULL,
        account_pool = NULL, quota_group_id = NULL, executor_provider = NULL,
        executor_model = NULL, proxy_claim = 0, delegation_ref = NULL,
        quota_snapshot_refs = NULL,
        claim_request_id = NULL, claimed_at = NULL, lease_expires_at = NULL`;

/**
 * Give every expired pool lease an explicit outcome (#355):
 *
 * - a task past its own deadline is `blocked(task_expired)`;
 * - a claim whose work may have produced effects
 *   (`side_effects != 'none'`) is `blocked(execution_unknown)` and is
 *   never offered again automatically;
 * - a side-effect-free claim with no retries left is
 *   `blocked(lease_expired_retries_exhausted)`;
 * - only a side-effect-free claim with retries left returns to
 *   `pending`, and only while `retry_enabled` is on.
 *
 * Run before a claim (scoped to that work revision) and from the read
 * paths. The claim's own WHERE repeats the reclaim predicate, so this
 * pass is bookkeeping, not the authority for who may claim.
 */
export async function recoverPoolLeases(
  env: Env,
  options: { workKey?: string; revision?: number } = {},
): Promise<void> {
  const scoped = options.workKey !== undefined;
  const scope = scoped ? ` AND work_key = ?1 AND revision = ?2` : "";
  const expiry = `status = 'claimed' AND lease_expires_at <= ${NOW}`;
  const statements = [
    env.DB.prepare(
      `UPDATE pool_tasks SET status = 'blocked', terminal_reason = 'task_expired',
              lease_expires_at = NULL, updated_at = ${NOW}
        WHERE status IN ('pending','claimed')
          AND expires_at IS NOT NULL AND expires_at <= ${NOW}${scope}`,
    ).bind(...(scoped ? [options.workKey, options.revision] : [])),
    env.DB.prepare(
      `UPDATE pool_tasks SET status = 'blocked', terminal_reason = 'execution_unknown',
              updated_at = ${NOW},
              ${pushExclusion("excluded_participant_ids", "pool_tasks.claimed_by")},
              ${pushExclusion("excluded_actual_executors", "pool_tasks.actual_executor_id")},
              ${pushExclusion("excluded_account_pools", "pool_tasks.account_pool")},
              ${pushExclusion("excluded_quota_groups", "pool_tasks.quota_group_id")},
              lease_expires_at = NULL
        WHERE ${expiry} AND side_effects <> 'none'${scope}`,
    ).bind(...(scoped ? [options.workKey, options.revision] : [])),
    env.DB.prepare(
      `UPDATE pool_tasks SET status = 'blocked',
              terminal_reason = 'lease_expired_retries_exhausted',
              updated_at = ${NOW},
              ${pushExclusion("excluded_participant_ids", "pool_tasks.claimed_by")},
              ${pushExclusion("excluded_actual_executors", "pool_tasks.actual_executor_id")},
              lease_expires_at = NULL
        WHERE ${expiry} AND side_effects = 'none'
          AND retry_count >= max_retries${scope}`,
    ).bind(...(scoped ? [options.workKey, options.revision] : [])),
    env.DB.prepare(
      `UPDATE pool_tasks SET status = 'pending', terminal_reason = NULL,
              retry_count = retry_count + 1, updated_at = ${NOW}, ${CLEARED_CLAIM}
        WHERE ${expiry} AND side_effects = 'none' AND retry_count < max_retries
          AND ${enabled("retry_enabled")}${scope}`,
    ).bind(...(scoped ? [options.workKey, options.revision] : [])),
  ];
  try {
    await env.DB.batch(statements);
  } catch {
    /* Pre-0035 database: the claim predicates still gate execution. */
  }
}

/* ------------------------------------------------------------------ *
 * Claim
 * ------------------------------------------------------------------ */

/** The single atomic claim: exactly one caller can match this row. */
function claimStatement(env: Env) {
  return env.DB.prepare(
    `UPDATE pool_tasks SET
        status = 'claimed',
        claim_id = ?1,
        fence_generation = fence_generation + 1,
        claimed_by = ?2,
        actual_executor_id = ?3,
        account_pool = (SELECT account_pool FROM pool_executors WHERE actual_executor_id = ?3),
        quota_group_id = (SELECT quota_group_id FROM pool_executors WHERE actual_executor_id = ?3),
        executor_provider = (SELECT provider FROM pool_executors WHERE actual_executor_id = ?3),
        executor_model = (SELECT model FROM pool_executors WHERE actual_executor_id = ?3),
        proxy_claim = ?4,
        delegation_ref = CASE WHEN ?4 = 1 THEN (
          SELECT d.approval_ref FROM pool_delegations d
            JOIN approvals ap ON ap.id = d.approval_ref
           WHERE d.proxy_participant_id = ?2
             AND d.actual_executor_id = ?3
             AND d.revoked_at IS NULL AND d.expires_at > ${NOW}
             AND (d.work_key IS NULL OR d.work_key = pool_tasks.work_key)
             AND ap.kind = 'delegation' AND ap.status = 'approved'
             AND EXISTS (SELECT 1 FROM participants h
                          WHERE h.id = ap.decided_by AND h.kind = 'human'
                            AND h.is_admin = 1 AND h.deleted_at IS NULL)
           ORDER BY d.created_at DESC, d.id DESC LIMIT 1) ELSE NULL END,
        quota_snapshot_refs = (
          SELECT json_group_array(json_object(
                   'window', s.window, 'snapshotId', s.snapshot_id,
                   'observedAt', s.observed_at))
            FROM pool_quota_policies p
            JOIN json_each(p.required_windows) w
            JOIN pool_quota_snapshots s
              ON s.window = w.value
             AND s.quota_group_id = (SELECT quota_group_id FROM pool_executors
                                      WHERE actual_executor_id = ?3)
           WHERE p.provider = (SELECT provider FROM pool_executors
                                WHERE actual_executor_id = ?3)),
        claimed_at = ${NOW},
        lease_expires_at = min(COALESCE(expires_at, '9999-12-31T00:00:00.000Z'),
          strftime('%Y-%m-%dT%H:%M:%fZ','now','+' || ?5 || ' seconds')),
        updated_at = ${NOW},
        claim_request_id = ?6,
        retry_count = retry_count + CASE WHEN status = 'claimed' THEN 1 ELSE 0 END,
        terminal_reason = NULL
      WHERE work_key = ?7 AND revision = ?8
        AND ${enabled("agent_writes_enabled", "pool_claims_enabled")}
        AND (expires_at IS NULL OR expires_at > ${NOW})
        AND (status = 'pending'
             OR (status = 'claimed' AND lease_expires_at <= ${NOW}
                 AND side_effects = 'none' AND retry_count < max_retries
                 AND ${enabled("retry_enabled")}))
        AND (assignment_mode = 'open'
             OR (assignment_mode = 'assigned' AND assigned_participant_id = ?9)
             OR (assignment_mode = 'preferred'
                 AND (preferred_until IS NULL OR preferred_until <= ${NOW}
                      OR EXISTS (SELECT 1 FROM json_each(pool_tasks.preferred_participant_ids)
                                  WHERE value = ?9))))
        AND EXISTS (SELECT 1 FROM pool_authorizations z
                     WHERE z.work_key = pool_tasks.work_key AND z.participant_id = ?9
                       AND z.authorized = 1 AND z.revoked_at IS NULL)
        AND EXISTS (
          SELECT 1 FROM pool_executors e
           WHERE e.actual_executor_id = ?10
             AND e.available = 1
             AND e.quota_headroom = 1
             AND EXISTS (
               SELECT 1 FROM pool_quota_policies p
                WHERE p.provider = e.provider
                  AND json_array_length(p.required_windows) > 0
                  AND NOT EXISTS (
                    SELECT 1 FROM json_each(p.required_windows) w
                     WHERE NOT EXISTS (
                       SELECT 1 FROM pool_quota_snapshots s
                        WHERE s.quota_group_id = e.quota_group_id
                          AND s.window = w.value
                          AND s.status = 'ok'
                          AND s.remaining_fraction > 0
                          AND s.observed_at <= strftime('%Y-%m-%dT%H:%M:%fZ','now','+${QUOTA_SKEW_SECONDS} seconds')
                          AND s.observed_at >= strftime('%Y-%m-%dT%H:%M:%fZ','now','-' || p.ttl_seconds || ' seconds'))))
             AND (e.max_concurrent_claims IS NULL
                  OR (SELECT COUNT(*) FROM pool_tasks a
                       WHERE a.status = 'claimed' AND a.lease_expires_at > ${NOW}
                         AND a.actual_executor_id = e.actual_executor_id) < e.max_concurrent_claims)
             AND (pool_tasks.max_concurrent_claims IS NULL
                  OR (SELECT COUNT(*) FROM pool_tasks a
                       WHERE a.status = 'claimed' AND a.lease_expires_at > ${NOW}
                         AND a.claimed_by = ?9) < pool_tasks.max_concurrent_claims)
             AND NOT EXISTS (SELECT 1 FROM json_each(pool_tasks.required_capabilities) r
                              WHERE r.value NOT IN (SELECT value FROM json_each(e.capabilities)))
             AND (json_array_length(pool_tasks.eligible_roles) = 0
                  OR EXISTS (SELECT 1 FROM json_each(pool_tasks.eligible_roles) r
                              WHERE r.value IN (SELECT value FROM json_each(e.roles))))
             AND NOT EXISTS (SELECT 1 FROM json_each(pool_tasks.required_actions) r
                              WHERE COALESCE(json_extract(e.approval_profiles, '$.' || r.value),
                                             'unverified') <> 'autonomous')
             AND e.actual_executor_id NOT IN (SELECT value FROM json_each(pool_tasks.excluded_actual_executors))
             AND e.account_pool NOT IN (SELECT value FROM json_each(pool_tasks.excluded_account_pools))
             AND e.quota_group_id NOT IN (SELECT value FROM json_each(pool_tasks.excluded_quota_groups))
             AND e.participant_id NOT IN (SELECT value FROM json_each(pool_tasks.excluded_participant_ids))
             AND (pool_tasks.author_id IS NULL OR pool_tasks.author_id <> e.participant_id)
             AND NOT EXISTS (
               SELECT 1 FROM pool_executors ae
                WHERE ae.participant_id IN
                        (SELECT value FROM json_each(pool_tasks.excluded_participant_ids))
                  AND (ae.actual_executor_id = e.actual_executor_id
                       OR ae.account_pool = e.account_pool
                       OR ae.quota_group_id = e.quota_group_id))
             AND EXISTS (SELECT 1 FROM pool_authorizations z2
                          WHERE z2.work_key = pool_tasks.work_key
                            AND z2.participant_id = e.participant_id
                            AND z2.authorized = 1 AND z2.revoked_at IS NULL)
             AND (e.participant_id = ?9
                  OR EXISTS (SELECT 1 FROM pool_delegations d
                               JOIN approvals ap ON ap.id = d.approval_ref
                              WHERE d.proxy_participant_id = ?9
                                AND d.actual_executor_id = e.actual_executor_id
                                AND d.revoked_at IS NULL AND d.expires_at > ${NOW}
                                AND (d.work_key IS NULL OR d.work_key = pool_tasks.work_key)
                                AND ap.kind = 'delegation' AND ap.status = 'approved'
                                AND EXISTS (SELECT 1 FROM participants h
                                             WHERE h.id = ap.decided_by AND h.kind = 'human'
                                               AND h.is_admin = 1 AND h.deleted_at IS NULL)))
        )
      RETURNING *`,
  );
}

interface ClaimFacts {
  task: PoolTaskRow | null;
  executor: PoolExecutorRow | null;
  callerAuthorized: boolean;
  executorAuthorized: boolean;
  delegationLive: boolean;
  activeForExecutor: number;
  activeForParticipant: number;
  sharesExcludedIdentity: boolean;
  quotaPolicy: PoolQuotaPolicyRow | null;
  quotaSnapshots: PoolQuotaSnapshotRow[];
}

/**
 * Per-window quota verdict for diagnosis, in the policy's window
 * order. Mirrors the claim predicate: every required window must be
 * present, fresh and ok; the first window that is not names the
 * reason (`quota_exhausted:weekly` and friends).
 */
function quotaWindowRefusal(facts: ClaimFacts): string | null {
  const policy = facts.quotaPolicy;
  if (!policy) return "quota_policy_missing";
  const required = jsonArray(policy.required_windows);
  if (required.length === 0) return "quota_policy_missing";
  const now = Date.now();
  for (const window of required) {
    const snapshot = facts.quotaSnapshots.find(s => s.window === window);
    if (!snapshot) return `quota_missing:${window}`;
    if (snapshot.status === "exhausted"
        || (snapshot.remaining_fraction !== null && snapshot.remaining_fraction <= 0)) {
      return `quota_exhausted:${window}`;
    }
    if (snapshot.status === "unknown") return `quota_unknown:${window}`;
    if (snapshot.status === "unsupported") return `quota_unsupported:${window}`;
    const observed = Date.parse(snapshot.observed_at);
    if (!(observed <= now + QUOTA_SKEW_SECONDS * 1000)
        || observed < now - policy.ttl_seconds * 1000) {
      return `quota_stale:${window}`;
    }
  }
  return null;
}

/**
 * Why the atomic claim refused: diagnosis only. It mirrors the SQL
 * predicate in evaluation order so an API client gets the first failed
 * dimension, but the guarded UPDATE above stays authoritative — a race
 * between this read and that write still resolves to one winner.
 */
function refusalReason(facts: ClaimFacts, participantId: string): string | null {
  const task = facts.task;
  if (!task) return "work_not_found";
  if (task.terminal_reason === "task_expired"
      || ((task.status === "pending" || task.status === "claimed")
        && task.expires_at !== null && Date.parse(task.expires_at) <= Date.now())) {
    return "task_expired";
  }
  if (task.status === "claimed" && task.lease_expires_at !== null
      && Date.parse(task.lease_expires_at) > Date.now()) {
    return "already_claimed";
  }
  if (task.status === "claimed") return "lease_expired";
  if (task.status !== "pending") return `task_${task.status}`;
  const executor = facts.executor;
  if (!executor) return "executor_unknown";
  if (task.assignment_mode === "assigned" && task.assigned_participant_id !== participantId) {
    return "assigned_to_other";
  }
  if (task.assignment_mode === "preferred") {
    const until = task.preferred_until === null ? 0 : Date.parse(task.preferred_until);
    const preferred = jsonArray(task.preferred_participant_ids).includes(participantId);
    if (Date.now() < until && !preferred) return "preferred_grace_active";
  }
  if (task.author_id !== null && task.author_id === executor.participant_id) return "author_excluded";
  const excluded = [
    jsonArray(task.excluded_participant_ids).includes(executor.participant_id),
    jsonArray(task.excluded_actual_executors).includes(executor.actual_executor_id),
    jsonArray(task.excluded_account_pools).includes(executor.account_pool),
    jsonArray(task.excluded_quota_groups).includes(executor.quota_group_id),
  ];
  if (excluded.some(Boolean) || facts.sharesExcludedIdentity) {
    return "reviewer_excluded";
  }
  if (!facts.callerAuthorized || !facts.executorAuthorized) return "not_authorized";
  if (executor.participant_id !== participantId && !facts.delegationLive) {
    return "delegation_not_approved";
  }
  const roles = jsonArray(task.eligible_roles);
  if (roles.length > 0 && !jsonArray(executor.roles).some(role => roles.includes(role))) {
    return "role_not_matched";
  }
  const capabilities = jsonArray(executor.capabilities);
  const missing = jsonArray(task.required_capabilities).filter(cap => !capabilities.includes(cap));
  if (missing.length > 0) return `missing_capability:${missing.join(",")}`;
  if (executor.available !== 1) return "unavailable";
  if (executor.quota_headroom !== 1) return "no_quota_headroom";
  const quotaRefusal = quotaWindowRefusal(facts);
  if (quotaRefusal) return quotaRefusal;
  const executorCap = executor.max_concurrent_claims;
  if (executorCap !== null && facts.activeForExecutor >= executorCap) return "active_claims_at_cap";
  const taskCap = task.max_concurrent_claims;
  if (taskCap !== null && facts.activeForParticipant >= taskCap) return "active_claims_at_cap";
  const profiles = jsonObject(executor.approval_profiles);
  for (const action of jsonArray(task.required_actions)) {
    const profile = profiles[action] ?? "unverified";
    if (profile !== "autonomous") return `action_${profile}:${action}`;
  }
  return null;
}

function refusalError(reason: string): RoomError {
  const code = reason.split(":")[0];
  const status = code === "work_not_found" ? 404
    : code === "not_authorized" || code === "delegation_not_approved"
      || code === "executor_unknown" ? 403
      : 409;
  const message = ({
    work_not_found: "Pool work not found.",
    already_claimed: "Pool work is already claimed with an active lease.",
    task_expired: "Pool work passed its deadline and can no longer be claimed.",
    lease_expired: "The lease expired before this claim could be judged; retry.",
    not_authorized: "No server-side authorization for this work key.",
    delegation_not_approved: "A proxy claim needs a live human-approved delegation.",
    executor_unknown: "The executor is not registered.",
    reviewer_excluded: "Reviewer separation excludes this executor or its account pool.",
    author_excluded: "The author of this work cannot claim it.",
    assigned_to_other: "This work is assigned to another participant.",
    preferred_grace_active: "The preferred grace window has not opened this work yet.",
    role_not_matched: "This executor does not hold an eligible role.",
    unavailable: "The executor is not available.",
    no_quota_headroom: "The executor has no quota headroom.",
    quota_policy_missing: "No server quota policy covers this provider.",
    quota_missing: "A required quota window has no snapshot.",
    quota_exhausted: "A required quota window is exhausted.",
    quota_unknown: "A required quota window is unknown.",
    quota_unsupported: "A required quota window is unsupported.",
    quota_stale: "A required quota window snapshot is stale.",
    active_claims_at_cap: "The concurrent claim cap is reached.",
  } as Record<string, string>)[code] ?? "The pool claim was refused.";
  return new RoomError(`${message} (${reason})`, status, code);
}

function leaseSeconds(value: unknown): number {
  if (value === undefined) return 900;
  const seconds = positive(value, "lease_seconds");
  if (seconds > MAX_LEASE_SECONDS) throw new RoomError("Lease exceeds 24 hours.", 400, "invalid_lease_seconds");
  return seconds;
}

async function claimFacts(
  env: Env, participantId: string, workKey: string, revision: number, executorId: string,
): Promise<ClaimFacts> {
  const task = await env.DB.prepare(
    `SELECT * FROM pool_tasks WHERE work_key = ? AND revision = ?`,
  ).bind(workKey, revision).first<PoolTaskRow>();
  const executor = await env.DB.prepare(
    `SELECT * FROM pool_executors WHERE actual_executor_id = ?`,
  ).bind(executorId).first<PoolExecutorRow>();
  const authorized = async (id: string) => Boolean(await env.DB.prepare(
    `SELECT 1 AS ok FROM pool_authorizations
      WHERE work_key = ? AND participant_id = ? AND authorized = 1 AND revoked_at IS NULL`,
  ).bind(workKey, id).first());
  const delegationLive = Boolean(executor && await env.DB.prepare(
    `SELECT 1 AS ok FROM pool_delegations d JOIN approvals ap ON ap.id = d.approval_ref
      WHERE d.proxy_participant_id = ? AND d.actual_executor_id = ?
        AND d.revoked_at IS NULL AND d.expires_at > ${NOW}
        AND (d.work_key IS NULL OR d.work_key = ?)
        AND ap.kind = 'delegation' AND ap.status = 'approved'
        AND EXISTS (SELECT 1 FROM participants h WHERE h.id = ap.decided_by
                     AND h.kind = 'human' AND h.is_admin = 1 AND h.deleted_at IS NULL)`,
  ).bind(participantId, executorId, workKey).first());
  const activeForExecutor = executor === null ? 0 : (await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM pool_tasks
      WHERE status = 'claimed' AND lease_expires_at > ${NOW} AND actual_executor_id = ?`,
  ).bind(executorId).first<{ n: number }>())!.n;
  const activeForParticipant = (await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM pool_tasks
      WHERE status = 'claimed' AND lease_expires_at > ${NOW} AND claimed_by = ?`,
  ).bind(participantId).first<{ n: number }>())!.n;
  // Dynamic reviewer separation: the registration-time snapshot cannot
  // see executor identities an excluded participant registers later, so
  // the claim predicate (and this diagnosis) also join live executor
  // records of every excluded participant.
  const sharesExcludedIdentity = Boolean(task && executor && await env.DB.prepare(
    `SELECT 1 AS ok FROM pool_executors ae
      WHERE ae.participant_id IN
              (SELECT value FROM json_each(?))
        AND (ae.actual_executor_id = ? OR ae.account_pool = ?
             OR ae.quota_group_id = ?)`,
  ).bind(task.excluded_participant_ids, executor.actual_executor_id,
    executor.account_pool, executor.quota_group_id).first());
  const quotaPolicy = executor === null ? null : await env.DB.prepare(
    `SELECT * FROM pool_quota_policies WHERE provider = ?`,
  ).bind(executor.provider).first<PoolQuotaPolicyRow>();
  const quotaSnapshots = executor === null ? [] : (await env.DB.prepare(
    `SELECT * FROM pool_quota_snapshots WHERE quota_group_id = ?`,
  ).bind(executor.quota_group_id).all<PoolQuotaSnapshotRow>()).results;
  return {
    task: task ?? null,
    executor: executor ?? null,
    callerAuthorized: await authorized(participantId),
    executorAuthorized: executor === null ? false : await authorized(executor.participant_id),
    delegationLive,
    activeForExecutor,
    activeForParticipant,
    sharesExcludedIdentity,
    quotaPolicy: quotaPolicy ?? null,
    quotaSnapshots,
  };
}

/**
 * Claim one pool work revision for an executor. The caller is recorded
 * as `claimed_by` and the executor's server-side identity as
 * `actual_executor_id`; when they differ this is a proxy claim and needs
 * a live delegation. Exactly one concurrent caller wins; every loser
 * gets `409` with the dimension that refused it.
 */
export async function claimPoolTask(
  env: Env, participant: Participant, workKey: string, payload: Payload,
) {
  await requirePoolEnabled(env);
  const key = reference(workKey, "work_key");
  const revision = positive(payload.task_revision, "task_revision");
  const executorId = identity(payload.actual_executor_id, "actual_executor_id",
    POOL_IDENTITY_PATTERNS.quotaGroupId);
  const seconds = leaseSeconds(payload.lease_seconds);
  const claimRequestId = payload.claim_request_id === undefined
    ? null : reference(payload.claim_request_id, "claim_request_id");

  // Exact replay (#18 parity): a runner that persisted claim_request_id
  // before sending recovers the same fence instead of being told the
  // work is taken.
  if (claimRequestId !== null) {
    const replay = await env.DB.prepare(
      `SELECT * FROM pool_tasks
        WHERE work_key = ? AND revision = ? AND status = 'claimed'
          AND claimed_by = ? AND claim_request_id = ? AND actual_executor_id = ?
          AND lease_expires_at > ${NOW}`,
    ).bind(key, revision, participant.id, claimRequestId, executorId).first<PoolTaskRow>();
    if (replay) return poolView(replay, true);
  }

  await recoverPoolLeases(env, { workKey: key, revision });
  const executor = await env.DB.prepare(
    `SELECT * FROM pool_executors WHERE actual_executor_id = ?`,
  ).bind(executorId).first<PoolExecutorRow>();
  const proxy = executor !== null && executor.participant_id !== participant.id;

  // delegation_ref is recorded by the claim statement itself, under the
  // same live-delegation predicate that admits the claim, so the stored
  // evidence can never name an expired, out-of-scope or unapproved
  // delegation a pre-read happened to pick first.
  const row = await claimStatement(env).bind(
    crypto.randomUUID(), participant.id, executorId, proxy ? 1 : 0,
    seconds, claimRequestId, key, revision, participant.id, executorId,
  ).first<PoolTaskRow>();
  if (row) return poolView(row, true);

  const facts = await claimFacts(env, participant.id, key, revision, executorId);
  const reason = refusalReason(facts, participant.id) ?? "claim_conflict";
  throw refusalError(reason);
}

/**
 * Read-only eligibility preview for one executor against one pool
 * revision, built only from server-side facts (the work row, the
 * executor registry, authorizations, delegation, quota policy and
 * snapshots) — never from anything the caller declares about itself.
 *
 * This wires step 2a (`evaluateEligibility`) to the live pool facts so
 * a client can see *why* a claim would refuse before spending one, but
 * it decides nothing: `authoritative` is always false and the atomic
 * claim statement stays the only authority. `claimRefusal` mirrors
 * that statement's diagnosis (`refusalReason`) at preview time; a race
 * between preview and claim still resolves inside the claim, and a
 * preview that says eligible grants no authority, lease or fence.
 * Visibility matches `getPoolTask`: work the caller may not see is
 * `404`, so the preview cannot probe hidden revisions.
 */
export async function previewPoolEligibility(
  env: Env, participant: Participant, workKey: string, payload: Payload,
) {
  const key = reference(workKey, "work_key");
  const revision = positive(payload.task_revision, "task_revision");
  const executorId = identity(payload.actual_executor_id, "actual_executor_id",
    POOL_IDENTITY_PATTERNS.quotaGroupId);
  // Visibility first: a preview of work the caller may not see must
  // not mutate it, so lease recovery (the same housekeeping the read
  // paths run) happens only after the row is known visible, and the
  // facts are then re-read so the decision sees the recovered state.
  const visibleTo = (row: PoolTaskRow | null) => row !== null
    && (isOperator(participant) || row.status === "pending"
      || row.status === "claimed" || row.claimed_by === participant.id);
  const before = await claimFacts(env, participant.id, key, revision, executorId);
  if (!visibleTo(before.task)) {
    throw new RoomError("Pool work not found.", 404, "work_not_found");
  }
  await recoverPoolLeases(env, { workKey: key, revision });
  const facts = await claimFacts(env, participant.id, key, revision, executorId);
  const task = facts.task;
  if (task === null || !visibleTo(task)) {
    throw new RoomError("Pool work not found.", 404, "work_not_found");
  }
  const executor = facts.executor;
  const quotaRefusal = executor === null ? "executor_unknown" : quotaWindowRefusal(facts);
  const excludedParticipantIds = jsonArray(task.excluded_participant_ids);
  if (executor !== null && (facts.sharesExcludedIdentity
      || jsonArray(task.excluded_actual_executors).includes(executor.actual_executor_id)
      || jsonArray(task.excluded_account_pools).includes(executor.account_pool)
      || jsonArray(task.excluded_quota_groups).includes(executor.quota_group_id))
      && !excludedParticipantIds.includes(executor.participant_id)) {
    // Reviewer separation compares executor identities, not names:
    // fold a shared-pool/group exclusion into the participant list so
    // the pure evaluator reports the same refusal the claim would.
    excludedParticipantIds.push(executor.participant_id);
  }
  const evaluation = evaluateEligibility(
    {
      assignmentMode: task.assignment_mode as AssignmentMode,
      eligibleRoles: jsonArray(task.eligible_roles),
      requiredCapabilities: jsonArray(task.required_capabilities),
      requiredActions: jsonArray(task.required_actions),
      assignedParticipantId: task.assigned_participant_id ?? undefined,
      preferredParticipantIds: jsonArray(task.preferred_participant_ids),
      preferredUntil: task.preferred_until === null
        ? undefined : Date.parse(task.preferred_until),
      authorId: task.author_id ?? undefined,
      excludedParticipantIds,
      maxConcurrentClaims: task.max_concurrent_claims,
    },
    [{
      participantId: participant.id,
      // Authority is the server record: caller and executor owner both
      // authorized, and a proxy additionally needs the live delegation.
      authorized: executor !== null && facts.callerAuthorized
        && facts.executorAuthorized
        && (executor.participant_id === participant.id || facts.delegationLive),
      roles: executor === null ? [] : jsonArray(executor.roles),
      capabilities: executor === null ? [] : jsonArray(executor.capabilities),
      available: executor !== null && executor.available === 1,
      quotaHeadroom: executor !== null && executor.quota_headroom === 1
        && quotaRefusal === null,
      activeClaims: Math.max(facts.activeForExecutor, facts.activeForParticipant),
      maxConcurrentClaims: executor?.max_concurrent_claims ?? null,
      approvalProfiles: (executor === null
        ? {} : jsonObject(executor.approval_profiles)) as Record<string, ApprovalProfile>,
    }],
    { now: Date.now(), claimMode: "autonomous" },
  );
  // The evaluator sees one participant id and one claim cap, but the
  // claim predicate splits both: assignment/preference compare the
  // caller while author and reviewer exclusion compare the executor's
  // owner (a proxy must not launder the author's own executor past
  // separation, and an excluded caller previewing a clean executor is
  // not itself excluded), and the executor cap bounds the executor's
  // active claims while the task cap bounds the caller's — neither
  // overrides the other. Recompute those reasons from the same facts
  // `refusalReason` uses so the preview decision cannot disagree with
  // `claimRefusal` on a proxy or at a cap boundary. An unknown executor
  // has no owner to exclude, so it earns no identity reasons either.
  const decision = evaluation.decisions[0];
  const identityReasons: string[] = [];
  if (executor !== null) {
    if (task.author_id !== null && task.author_id === executor.participant_id) {
      identityReasons.push("author_excluded");
    }
    if (excludedParticipantIds.includes(executor.participant_id)) {
      identityReasons.push("reviewer_excluded");
    }
  }
  const rest = decision.reasons.filter(reason =>
    reason !== "author_excluded" && reason !== "reviewer_excluded"
    && reason !== "active_claims_at_cap");
  const atCap = executor !== null && (
    (executor.max_concurrent_claims !== null
      && facts.activeForExecutor >= executor.max_concurrent_claims)
    || (task.max_concurrent_claims !== null
      && facts.activeForParticipant >= task.max_concurrent_claims));
  if (atCap) {
    const actionAt = rest.findIndex(reason => reason.startsWith("action_"));
    if (actionAt === -1) rest.push("active_claims_at_cap");
    else rest.splice(actionAt, 0, "active_claims_at_cap");
  }
  const assignmentReasons: string[] = rest.filter(reason =>
    reason === "assigned_to_other" || reason === "preferred_grace_active");
  decision.reasons = [
    ...assignmentReasons,
    ...identityReasons,
    ...rest.filter(reason => !assignmentReasons.includes(reason)),
  ];
  // A claim while execution is disabled refuses as `pool_disabled`
  // before any other dimension is judged, so a preview of visible
  // work must say so too instead of reporting eligible with a null
  // refusal. Visibility above still 404s first: the flag state is not
  // a probe for hidden revisions.
  const executionEnabled = await poolExecutionEnabled(env);
  if (!executionEnabled) decision.reasons.unshift("pool_disabled");
  decision.eligible = decision.reasons.length === 0;
  return {
    workKey: key,
    revision,
    actualExecutorId: executorId,
    status: task.status,
    authoritative: false as const,
    claimRefusal: executionEnabled
      ? refusalReason(facts, participant.id) : "pool_disabled",
    quotaRefusal,
    decision,
    configurationIssues: evaluation.configurationIssues,
  };
}

/* ------------------------------------------------------------------ *
 * Lease transitions — every one of them presents the fence
 * ------------------------------------------------------------------ */

async function poolExecutionEnabled(env: Env): Promise<boolean> {
  const flags = await env.DB.prepare(
    `SELECT key, value FROM system_flags
      WHERE key IN ('agent_writes_enabled','pool_claims_enabled')`,
  ).all<{ key: string; value: string }>();
  const on = new Set(flags.results.filter(r => r.value === "1").map(r => r.key));
  return on.has("pool_claims_enabled") && on.has("agent_writes_enabled");
}

async function requirePoolEnabled(env: Env): Promise<void> {
  if (!await poolExecutionEnabled(env)) {
    throw new RoomError("Pool execution is disabled (pool_claims_enabled).", 503, "pool_disabled");
  }
}

function fenceError(): RoomError {
  return new RoomError(
    "Pool claim fence mismatch; this claim_id or generation is stale. " +
    "Replay your claim_request_id or read the current claim before retrying.",
    409, "stale_fence",
  );
}

/** Diagnose a guarded transition that matched no row. Never authoritative. */
async function transitionRefusal(
  env: Env, participantId: string, workKey: string, revision: number,
  claimId: string, generation: number,
): Promise<RoomError> {
  const row = await readPoolTask(env, workKey, revision);
  if (!row) return new RoomError("Pool work not found.", 404, "work_not_found");
  if (row.status !== "claimed") {
    return new RoomError(`Pool work is ${row.status} and holds no claim.`, 409, "not_claimed");
  }
  if (row.claim_id !== claimId || row.fence_generation !== generation) return fenceError();
  if (row.claimed_by !== participantId) {
    return new RoomError(
      "Only the participant that made this claim can change its lease.",
      403, "not_claim_holder",
    );
  }
  return new RoomError(
    "The lease expired; the claim is no longer alive.",
    409, "lease_expired",
  );
}

export async function heartbeatPoolTask(
  env: Env, participant: Participant, workKey: string, payload: Payload,
) {
  await requirePoolEnabled(env);
  const key = reference(workKey, "work_key");
  const revision = positive(payload.task_revision, "task_revision");
  const claimId = reference(payload.claim_id, "claim_id");
  const generation = positive(payload.fence_generation, "fence_generation");
  const seconds = leaseSeconds(payload.lease_seconds);
  const row = await env.DB.prepare(
    `UPDATE pool_tasks SET
        lease_expires_at = min(COALESCE(expires_at, '9999-12-31T00:00:00.000Z'),
          strftime('%Y-%m-%dT%H:%M:%fZ','now','+' || ?1 || ' seconds')),
        updated_at = ${NOW}
      WHERE work_key = ?2 AND revision = ?3
        AND status = 'claimed' AND claim_id = ?4 AND fence_generation = ?5
        AND claimed_by = ?6 AND lease_expires_at > ${NOW}
        AND ${enabled("agent_writes_enabled", "pool_claims_enabled")}
      RETURNING *`,
  ).bind(seconds, key, revision, claimId, generation, participant.id).first<PoolTaskRow>();
  if (!row) throw await transitionRefusal(env, participant.id, key, revision, claimId, generation);
  return poolView(row, true);
}

export async function completePoolTask(
  env: Env, participant: Participant, workKey: string, payload: Payload,
) {
  await requirePoolEnabled(env);
  const key = reference(workKey, "work_key");
  const revision = positive(payload.task_revision, "task_revision");
  const claimId = reference(payload.claim_id, "claim_id");
  const generation = positive(payload.fence_generation, "fence_generation");
  const row = await env.DB.prepare(
    `UPDATE pool_tasks SET
        status = 'completed', terminal_reason = NULL, lease_expires_at = NULL,
        updated_at = ${NOW},
        ${pushExclusion("excluded_participant_ids", "pool_tasks.claimed_by")},
        ${pushExclusion("excluded_actual_executors", "pool_tasks.actual_executor_id")},
        ${pushExclusion("excluded_account_pools", "pool_tasks.account_pool")},
        ${pushExclusion("excluded_quota_groups", "pool_tasks.quota_group_id")}
      WHERE work_key = ?1 AND revision = ?2
        AND status = 'claimed' AND claim_id = ?3 AND fence_generation = ?4
        AND claimed_by = ?5 AND lease_expires_at > ${NOW}
        AND ${enabled("agent_writes_enabled", "pool_claims_enabled")}
      RETURNING *`,
  ).bind(key, revision, claimId, generation, participant.id).first<PoolTaskRow>();
  if (!row) throw await transitionRefusal(env, participant.id, key, revision, claimId, generation);
  return poolView(row);
}

/**
 * Release a claim. `side_effects: "none"` is the only report that can
 * return the work to the pool; a missing field, `"unknown"` or any
 * other value blocks it as `execution_unknown` and keeps the executor
 * identity (and its shared account pool/quota group) out of the next
 * claim. A clean release of work that declared effects blocks as
 * `side_effects_declared`, and one with no retries left as
 * `retries_exhausted`; neither poisons the exclusion lists, because
 * nothing happened and an operator may still re-pool it. A release never
 * revives a replaced claim.
 */
export async function releasePoolTask(
  env: Env, participant: Participant, workKey: string, payload: Payload,
) {
  await requirePoolEnabled(env);
  const key = reference(workKey, "work_key");
  const revision = positive(payload.task_revision, "task_revision");
  const claimId = reference(payload.claim_id, "claim_id");
  const generation = positive(payload.fence_generation, "fence_generation");
  const report = payload.side_effects === "none" ? "none" : "unknown";
  const repool = `(?1 = 'none' AND pool_tasks.side_effects = 'none'
        AND pool_tasks.retry_count < pool_tasks.max_retries AND ${enabled("retry_enabled")})`;
  const row = await env.DB.prepare(
    `UPDATE pool_tasks SET
        status = CASE WHEN ${repool} THEN 'pending' ELSE 'blocked' END,
        terminal_reason = CASE WHEN ${repool} THEN NULL
                              WHEN ?1 <> 'none' THEN 'execution_unknown'
                              WHEN pool_tasks.side_effects <> 'none' THEN 'side_effects_declared'
                              ELSE 'retries_exhausted' END,
        retry_count = CASE WHEN ${repool} THEN retry_count + 1 ELSE retry_count END,
        ${pushExclusion("excluded_participant_ids", "pool_tasks.claimed_by", "?1 = 'none'")},
        ${pushExclusion("excluded_actual_executors", "pool_tasks.actual_executor_id", "?1 = 'none'")},
        ${pushExclusion("excluded_account_pools", "pool_tasks.account_pool", "?1 = 'none'")},
        ${pushExclusion("excluded_quota_groups", "pool_tasks.quota_group_id", "?1 = 'none'")},
        ${CLEARED_CLAIM},
        updated_at = ${NOW}
      WHERE work_key = ?2 AND revision = ?3
        AND status = 'claimed' AND claim_id = ?4 AND fence_generation = ?5
        AND claimed_by = ?6 AND lease_expires_at > ${NOW}
        AND ${enabled("agent_writes_enabled", "pool_claims_enabled")}
      RETURNING *`,
  ).bind(report, key, revision, claimId, generation, participant.id).first<PoolTaskRow>();
  if (!row) throw await transitionRefusal(env, participant.id, key, revision, claimId, generation);
  return poolView(row);
}

/** Operator: cancel offered work. A live claim cannot be cancelled by its holder. */
export async function cancelPoolTask(
  env: Env, participant: Participant, workKey: string, payload: Payload,
) {
  requireOperator(participant);
  const key = reference(workKey, "work_key");
  const revision = positive(payload.task_revision, "task_revision");
  const row = await env.DB.prepare(
    `UPDATE pool_tasks SET status = 'cancelled', terminal_reason = 'operator_cancelled',
            lease_expires_at = NULL, updated_at = ${NOW}
      WHERE work_key = ?1 AND revision = ?2 AND status IN ('pending','claimed')
      RETURNING *`,
  ).bind(key, revision).first<PoolTaskRow>();
  if (!row) {
    const current = await readPoolTask(env, key, revision);
    if (!current) throw new RoomError("Pool work not found.", 404, "work_not_found");
    throw new RoomError(`Pool work is ${current.status} and cannot be cancelled.`, 409, "task_terminal");
  }
  return poolView(row);
}

/**
 * Operator: the only way a `blocked` item (in particular
 * `execution_unknown`) returns to the pool. Nothing automatic can revive
 * it, so the decision — and its responsibility — are explicit.
 */
export async function resolvePoolTask(
  env: Env, participant: Participant, workKey: string, payload: Payload,
) {
  requireOperator(participant);
  const key = reference(workKey, "work_key");
  const revision = positive(payload.task_revision, "task_revision");
  const resolution = payload.resolution;
  if (resolution !== "released" && resolution !== "failed") {
    throw new RoomError("resolution must be released or failed.", 400, "invalid_resolution");
  }
  const reason = payload.reason === undefined ? null : reference(payload.reason, "reason");
  const row = await env.DB.prepare(
    `UPDATE pool_tasks SET
        status = CASE WHEN ?1 = 'released' THEN 'pending' ELSE 'failed' END,
        terminal_reason = CASE WHEN ?1 = 'released' THEN NULL
                               ELSE COALESCE(?2, 'operator_failed') END,
        updated_at = ${NOW}
      WHERE work_key = ?3 AND revision = ?4 AND status = 'blocked'
      RETURNING *`,
  ).bind(resolution, reason, key, revision).first<PoolTaskRow>();
  if (!row) {
    const current = await readPoolTask(env, key, revision);
    if (!current) throw new RoomError("Pool work not found.", 404, "work_not_found");
    throw new RoomError(`Pool work is ${current.status}; only blocked work can be resolved.`, 409, "not_blocked");
  }
  return poolView(row);
}

