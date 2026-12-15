/** Task Pool manifest v2 candidate contract: a pure, fail-closed
 * validation and normalization function (Task Pool step 2b; lobby
 * #310/#323/#335).
 *
 * A v2 "candidate" is the untrusted document a later pool step would
 * compose from a proposal: the work key, the fencing generation, the
 * policy claim ceiling and one entry per candidate with its actual
 * executor, quota snapshot and claim state. This module checks that
 * document and normalizes it; it creates no task, approval, claim or
 * delivery and touches no DB, HTTP route or manifest v1 path.
 *
 * Invariants (each is a reason code the caller can assert on):
 * - A v2 candidate is never executable. `executable` must be explicitly
 *   `false` (a `true`, a non-boolean or a missing field is a defect) and
 *   `claimPath` must name `v1_approval`, so execution can only ever go
 *   through the existing v1 approval/claim path. A self-declared
 *   `approvalRef` is rejected: approval is never a document claim.
 * - Only declared fields are allowed, at every level. An unknown field,
 *   mode, state, quota status, window or source is a defect, never a
 *   quiet default, and an issue anywhere makes the whole candidate
 *   unusable (`normalized: null`, nobody claimable).
 * - Claim caps and counters are integers. `1.5`, `NaN`, `Infinity`,
 *   `0` for a cap and a negative counter are invalid, never rounded,
 *   never "uncapped".
 * - The policy cap is a ceiling: a candidate's own cap can only lower
 *   it (`min(policy, candidate)`), never raise it.
 * - Authority is explicit; a missing `authorized` is a defect, not
 *   `false`, and a document never grants it.
 * - Quota is multi-window and the window set is server policy. Which
 *   windows bind an account (`5h` and `weekly` together for an
 *   Anthropic-style plan) is decided by `options.quotaPolicy`, a
 *   server-side input kept apart from the untrusted document: a
 *   candidate cannot omit, shrink or override a required window, and a
 *   missing policy, a provider the policy does not cover or an empty
 *   required-window set fails closed instead of meaning "no limit".
 * - Every required window is AND-evaluated: each one must be present,
 *   freshly observed (`!stale`), `ok` and above zero for an autonomous
 *   claim. Each window reports its own reason
 *   (`quota_exhausted:<window>`, `quota_unknown:<window>`,
 *   `quota_unsupported:<window>`, `quota_stale:<window>`), so one
 *   blocking window never hides behind a healthy sibling. A window set
 *   that is a strict one-window subset is the single-window bypass and
 *   is a document defect, as are a missing, duplicated or non-policy
 *   window.
 * - A reset is not a promotion: an `exhausted` window stays blocked
 *   after `resetAt` has passed; only a new `observedAt` snapshot can
 *   make it claimable again. The caller's `now` only adds
 *   `quota_reset_requires_new_snapshot:<window>` so the next step knows
 *   to re-observe.
 * - A low but positive remainder is not a block.
 * - Interruption states are explicit and never auto-resume: only
 *   `running` is claimable, `interrupted_*`/`superseded` require an
 *   explicit `autoResume: false`, and fencing accepts only the current
 *   `generation`, so a stale session's late write cannot overwrite a
 *   replaced result.
 * - The executor is recorded as an alias identity only: provider,
 *   account alias, quota group id and model. A secret-shaped value is a
 *   defect in every one of those fields, not just the alias, because
 *   credentials and session values never enter a task record.
 * - A shared quota group/window and a reused `snapshotId` describe one
 *   snapshot across every candidate *and* every window: entries that
 *   disagree about it make the whole document defective
 *   (`quota_group_snapshot_mismatch`, `quota_snapshot_id_conflict`), so
 *   the same capacity cannot be counted twice with two answers.
 * - Timestamps must name a real calendar instant: a rolled-over date
 *   such as `2026-02-30T00:00:00Z` is a defect, never silently March.
 * - One defect anywhere makes the whole document unusable: `valid` is
 *   false, `normalized` is null, and no candidate verdict says
 *   `claimable: true` (a well-formed sibling that would otherwise
 *   claim is reported `document_invalid` instead).
 */

export const MANIFEST_V2_SCHEMA_VERSION = "2.0";
/** The only claim path a v2 candidate may name: execution stays in v1. */
export const MANIFEST_V2_CLAIM_PATH = "v1_approval";

/** Claim lifecycle vocabulary (#323 §4). */
export const MANIFEST_V2_CLAIM_STATES = [
  "running",
  "interrupted_quota",
  "interrupted_unknown",
  "superseded",
  "completed",
  "failed",
] as const;
export type ManifestV2ClaimState = (typeof MANIFEST_V2_CLAIM_STATES)[number];

/** Quota snapshot status vocabulary (#321/#323/#329). */
export const MANIFEST_V2_QUOTA_STATUSES = [
  "ok",
  "exhausted",
  "unknown",
  "unsupported",
  "stale",
] as const;
export type ManifestV2QuotaStatus = (typeof MANIFEST_V2_QUOTA_STATUSES)[number];

/** Quota windows shared by the usage registry and the pool contract. */
export const MANIFEST_V2_QUOTA_WINDOWS = ["5h", "daily", "weekly", "monthly"] as const;
export type ManifestV2QuotaWindow = (typeof MANIFEST_V2_QUOTA_WINDOWS)[number];

/** Where a quota snapshot came from; a fabricated value is never official. */
export const MANIFEST_V2_QUOTA_SOURCES = [
  "official_cli",
  "official_ui",
  "user_capture",
  "self_report",
] as const;
export type ManifestV2QuotaSource = (typeof MANIFEST_V2_QUOTA_SOURCES)[number];

/** Declared assignment mode. Matching metadata only, never authority. */
export const MANIFEST_V2_ASSIGNMENT_MODES = ["open", "preferred", "assigned"] as const;
export type ManifestV2AssignmentMode = (typeof MANIFEST_V2_ASSIGNMENT_MODES)[number];

/** Caller-supplied inputs; nothing here is read from the document. */
export interface ManifestV2Options {
  /**
   * The task's current fencing generation. When given, the document must
   * declare exactly it; a lower one is a stale session's write and is
   * refused instead of overwriting a replacement.
   */
  currentGeneration?: number;
  /**
   * Assisted path only: let a well-formed `unknown`/`unsupported`/`stale`
   * quota be claimable by an explicit operator decision. Defaults to
   * false, so an autonomous claim never treats unknown as free capacity.
   * An `exhausted` window is never opened by this flag.
   */
  allowQuotaUnknown?: boolean;
  /**
   * Server-side provider policy and the only source of the required
   * window set. It is trusted input kept outside the document on
   * purpose: the untrusted candidate supplies observations, never which
   * windows bind. Missing or unsound policy fails closed.
   */
  quotaPolicy?: ManifestV2QuotaPolicy;
  /**
   * Evaluation instant (ISO-8601). Only used to tell whether a blocked
   * window's `resetAt` has passed, which demands a new snapshot; it
   * never promotes a window to `ok`.
   */
  now?: string;
}

/**
 * The server's own statement of which quota windows bind each provider.
 * `providers` is keyed by provider id, and each entry lists every window
 * that provider enforces, in the order reported back.
 */
export interface ManifestV2QuotaPolicy {
  providers: Record<string, readonly ManifestV2QuotaWindow[]>;
}

/** The executor identity recorded on a claim. Aliases only, never secrets. */
export interface ManifestV2ActualExecutor {
  provider: string;
  accountAlias: string;
  quotaGroupId: string;
  model: string;
}

/** A normalized quota snapshot; `effectiveStatus` folds `ok` + 0 into exhausted. */
export interface ManifestV2NormalizedQuota {
  quotaGroupId: string;
  window: ManifestV2QuotaWindow;
  status: ManifestV2QuotaStatus;
  effectiveStatus: ManifestV2QuotaStatus;
  remainingFraction: number | null;
  resetAt: string | null;
  observedAt: string;
  snapshotId: string;
  source: ManifestV2QuotaSource;
}

export interface ManifestV2NormalizedCandidate {
  participantId: string;
  authorized: boolean;
  maxConcurrentClaims: number | null;
  activeClaims: number;
  effectiveMaxConcurrentClaims: number;
  remainingClaims: number;
  actualExecutor: ManifestV2ActualExecutor;
  /** One snapshot per required window, in the server policy's order. */
  quotas: ManifestV2NormalizedQuota[];
  /** The server policy's window set this entry was checked against. */
  requiredWindows: ManifestV2QuotaWindow[];
  claimState: ManifestV2ClaimState;
  autoResume: boolean;
  claimable: boolean;
  requiresOperatorDecision: boolean;
}

/**
 * One window's verdict. The reason is per window, so a caller (and a
 * reviewer) can see exactly which limit binds instead of one blanket
 * `quota_exhausted`.
 */
export interface ManifestV2QuotaWindowDecision {
  window: ManifestV2QuotaWindow;
  status: ManifestV2QuotaStatus;
  effectiveStatus: ManifestV2QuotaStatus;
  remainingFraction: number | null;
  resetAt: string | null;
  /** Why this window blocks an autonomous claim, or `null` when it does not. */
  blockReason: string | null;
  /** `resetAt` has passed: a new `observedAt` snapshot is required. */
  requiresNewSnapshot: boolean;
  /** Only an explicit operator decision (assisted path) may use it. */
  requiresOperatorDecision: boolean;
}

/** One candidate entry's verdict, always present for every input entry. */
export interface ManifestV2CandidateDecision {
  participantId: string | null;
  /** Contract defects; any issue makes this entry (and the document) unusable. */
  issues: string[];
  /** Why a well-formed entry may not claim now, in evaluation order. */
  reasons: string[];
  /**
   * True only when the whole document is valid and this entry may claim
   * now. A sibling's defect makes it false with a `document_invalid`
   * reason, so a verdict never contradicts `valid: false`.
   */
  claimable: boolean;
  requiresOperatorDecision: boolean;
  effectiveMaxConcurrentClaims: number | null;
  remainingClaims: number | null;
  /** The server policy's window set for this entry's provider. */
  requiredWindows: string[];
  /** One verdict per required window, in policy order. */
  quotaWindows: ManifestV2QuotaWindowDecision[];
}

/** The whole validation. `executable` is `false` in every outcome. */
export interface ManifestV2Validation {
  executable: false;
  /** True only when the document and every candidate entry are well formed. */
  valid: boolean;
  /** Document-level reason codes, in evaluation order. */
  issues: string[];
  /** One verdict per input candidate, in input order. */
  candidates: ManifestV2CandidateDecision[];
  /** Well-formed, currently claimable participant ids, in input order. */
  claimable: string[];
  /** The normalized contract, or null when the document is defective. */
  normalized: {
    schemaVersion: typeof MANIFEST_V2_SCHEMA_VERSION;
    workKey: string;
    revision: number;
    generation: number;
    assignmentMode: ManifestV2AssignmentMode;
    executable: false;
    claimPath: typeof MANIFEST_V2_CLAIM_PATH;
    policyMaxConcurrentClaims: number;
    candidates: ManifestV2NormalizedCandidate[];
  } | null;
}

type JsonObject = Record<string, unknown>;

const DOCUMENT_FIELDS = [
  "schemaVersion",
  "workKey",
  "revision",
  "generation",
  "assignmentMode",
  "executable",
  "claimPath",
  "approvalRef",
  "policyMaxConcurrentClaims",
  "candidates",
] as const;
const CANDIDATE_FIELDS = [
  "participantId",
  "authorized",
  "maxConcurrentClaims",
  "activeClaims",
  "actualExecutor",
  "quotas",
  "claimState",
  "autoResume",
] as const;
const EXECUTOR_FIELDS = ["provider", "accountAlias", "quotaGroupId", "model"] as const;
const QUOTA_FIELDS = [
  "quotaGroupId",
  "window",
  "status",
  "remainingFraction",
  "resetAt",
  "observedAt",
  "snapshotId",
  "source",
] as const;
const QUOTA_POLICY_FIELDS = ["providers"] as const;

const WORK_KEY = /^[a-z0-9][a-z0-9:._-]{0,127}$/;
const PARTICIPANT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const PROVIDER = /^[a-z0-9][a-z0-9._-]{0,63}$/;
/** A non-secret account alias. No `@`, `/`, `:` or whitespace, so not an email. */
const ACCOUNT_ALIAS = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const QUOTA_GROUP_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SNAPSHOT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
/** Prefixes of credentials; an alias must never look like one. */
const SECRET_SHAPED = /^(sk-|pk-|rk-|ghp_|gho_|ghu_|ghs_|github_pat_|xox[abposr]-|AKIA|ASIA|eyJ|Bearer)/;
const TIMESTAMP =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:(Z)|([+-])(\d{2}):(\d{2}))$/;

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
/** Integers only: 1.5, NaN, Infinity and strings are not claim caps. */
const isPositiveInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const isNonNegativeInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const isText = (value: unknown, max = 128): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= max &&
  value === value.trim() && !/[\u0000-\u001f\u007f]/.test(value);
/** Days in a month of a proleptic Gregorian year (`month` is 1-12). */
const daysInMonth = (year: number, month: number): number =>
  new Date(Date.UTC(year, month, 0)).getUTCDate();
/**
 * A timestamp must name a real calendar instant as written. A Date
 * parser silently rolls `2026-02-30` into March, so the year, month and
 * day are checked against the calendar itself before the parse is
 * accepted; the wall-clock fields are local to the stated offset, so
 * they are validated as written rather than after conversion.
 */
const isTimestamp = (value: unknown): value is string => {
  if (typeof value !== "string") return false;
  const match = TIMESTAMP.exec(value);
  if (match === null) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (month < 1 || month > 12) return false;
  if (day < 1 || day > daysInMonth(year, month)) return false;
  if (hour > 23 || minute > 59 || second > 59) return false;
  if (match[7] === undefined) {
    if (Number(match[9]) > 23 || Number(match[10]) > 59) return false;
  }
  return Number.isFinite(Date.parse(value));
};
const inList = (value: unknown, list: readonly string[]): boolean =>
  typeof value === "string" && list.includes(value);

/**
 * Shared non-secret identity vocabulary for Task Pool step 3, so a pool
 * executor record uses exactly the manifest v2 spelling rules instead of
 * inventing a second set. Read-only exports: nothing here changes how a
 * manifest is validated.
 */
export const POOL_IDENTITY_PATTERNS = {
  workKey: WORK_KEY,
  participantId: PARTICIPANT_ID,
  provider: PROVIDER,
  accountAlias: ACCOUNT_ALIAS,
  quotaGroupId: QUOTA_GROUP_ID,
  snapshotId: SNAPSHOT_ID,
  secretShaped: SECRET_SHAPED,
} as const;
/** Calendar-exact ISO-8601 check (rejects 2026-02-30 and 24:00:00). */
export const isCalendarTimestamp = isTimestamp;
export const isPositiveIntegerValue = isPositiveInteger;

function unknownFields(value: JsonObject, allowed: readonly string[], scope: string): string[] {
  return Object.keys(value)
    .filter(key => !allowed.includes(key))
    .map(key => `unknown_field:${scope}.${key}`);
}

/**
 * The effective per-agent claim cap: the policy value is a ceiling and a
 * candidate's own cap can only lower it. `null`/absent on the candidate
 * side means the policy cap. An invalid policy or candidate cap is
 * `null` here, never a guess; the validator reports the reason code.
 */
export function effectiveMaxConcurrentClaims(
  policyCap: unknown,
  candidateCap?: unknown,
): number | null {
  if (!isPositiveInteger(policyCap)) return null;
  if (candidateCap === undefined || candidateCap === null) return policyCap;
  if (!isPositiveInteger(candidateCap)) return null;
  return Math.min(policyCap, candidateCap);
}

interface CandidateOutcome {
  decision: ManifestV2CandidateDecision;
  normalized: ManifestV2NormalizedCandidate | null;
}

/** The snapshot contents two candidates must agree on inside one group. */
const SHARED_GROUP_KEYS = [
  "snapshotId",
  "status",
  "remainingFraction",
  "resetAt",
  "observedAt",
  "source",
] as const;
/** A snapshot id names one snapshot, whatever group or window uses it. */
const SHARED_SNAPSHOT_KEYS = [
  "quotaGroupId",
  "window",
  ...SHARED_GROUP_KEYS,
] as const;

const sameQuotaFields = (
  a: ManifestV2NormalizedQuota,
  b: ManifestV2NormalizedQuota,
  keys: readonly (keyof ManifestV2NormalizedQuota)[],
): boolean => keys.every(key => a[key] === b[key]);

/**
 * Cross-entry quota consistency: two entries that name the same
 * `(quotaGroupId, window)` — whoever's candidate they belong to — are
 * describing the same account capacity and must carry the same
 * snapshot; an entry that reuses another's `snapshotId` must describe
 * that snapshot identically, including its window. A disagreement is a
 * document defect, not a ranking question: counting one group as
 * `ok 0.7` for one entry and `exhausted` for another would let the same
 * capacity be spent twice. Each code is reported once, in a fixed
 * order.
 */
function quotaSnapshotConsistencyIssues(
  candidates: readonly ManifestV2NormalizedCandidate[],
): string[] {
  const entries = candidates.flatMap(candidate => candidate.quotas);
  let groupMismatch = false;
  let snapshotConflict = false;
  for (let i = 0; i < entries.length; i += 1) {
    for (let j = i + 1; j < entries.length; j += 1) {
      const a = entries[i];
      const b = entries[j];
      if (a.quotaGroupId === b.quotaGroupId && a.window === b.window) {
        if (!sameQuotaFields(a, b, SHARED_GROUP_KEYS)) groupMismatch = true;
      } else if (a.snapshotId === b.snapshotId &&
                 !sameQuotaFields(a, b, SHARED_SNAPSHOT_KEYS)) {
        snapshotConflict = true;
      }
    }
  }
  const issues: string[] = [];
  if (groupMismatch) issues.push("quota_group_snapshot_mismatch");
  if (snapshotConflict) issues.push("quota_snapshot_id_conflict");
  return issues;
}

/**
 * Read the server's provider policy. Nothing in the document can reach
 * this value: an absent policy, a malformed map or a provider entry that
 * cannot say which windows it enforces fails closed, because "no
 * required windows" would otherwise read as "no limit". A provider the
 * policy does not name is reported per candidate as unsupported.
 */
function readQuotaPolicy(
  policy: unknown,
  issues: string[],
): Map<string, ManifestV2QuotaWindow[]> | null {
  const before = issues.length;
  const required = new Map<string, ManifestV2QuotaWindow[]>();
  if (policy === undefined || policy === null) {
    issues.push("quota_policy_missing");
    return null;
  }
  if (!isObject(policy)) {
    issues.push("quota_policy_invalid");
    return null;
  }
  issues.push(...unknownFields(policy, QUOTA_POLICY_FIELDS, "quota_policy"));
  if (!isObject(policy.providers)) {
    issues.push("quota_policy_invalid");
    return null;
  }
  for (const [provider, windows] of Object.entries(policy.providers)) {
    if (!PROVIDER.test(provider)) {
      issues.push("quota_policy_invalid");
      continue;
    }
    if (!Array.isArray(windows)) {
      issues.push("quota_policy_invalid");
      continue;
    }
    const known: ManifestV2QuotaWindow[] = [];
    let sound = true;
    for (const window of windows) {
      if (!inList(window, MANIFEST_V2_QUOTA_WINDOWS)) {
        issues.push("quota_policy_window_invalid:" + provider);
        sound = false;
      } else if (known.includes(window as ManifestV2QuotaWindow)) {
        issues.push("quota_policy_window_duplicate:" + provider);
        sound = false;
      } else {
        known.push(window as ManifestV2QuotaWindow);
      }
    }
    if (windows.length === 0) {
      issues.push("quota_policy_required_windows_empty:" + provider);
      sound = false;
    }
    // Only a sound entry may define the binding set; an unsound one is
    // reported and leaves its provider unsupported.
    if (sound) required.set(provider, known);
  }
  if (issues.length > before) return null;
  return required;
}

/**
 * Validate an untrusted manifest v2 candidate document. Pure: the same
 * document and options always give the same result, no input is mutated,
 * and nothing is executed. A defective document admits nobody.
 */
export function validateManifestV2(
  input: unknown,
  options: ManifestV2Options = {},
): ManifestV2Validation {
  const issues: string[] = [];
  const invalid = (): ManifestV2Validation => ({
    executable: false,
    valid: false,
    issues,
    candidates: [],
    claimable: [],
    normalized: null,
  });

  if (options.currentGeneration !== undefined && !isPositiveInteger(options.currentGeneration)) {
    issues.push("current_generation_invalid");
  }
  if (options.now !== undefined && !isTimestamp(options.now)) {
    issues.push("now_invalid");
  }
  if (!isObject(input)) {
    issues.push("document_not_object");
    return invalid();
  }

  issues.push(...unknownFields(input, DOCUMENT_FIELDS, "document"));

  if (!("schemaVersion" in input)) issues.push("schema_version_missing");
  else if (input.schemaVersion !== MANIFEST_V2_SCHEMA_VERSION) issues.push("schema_version_invalid");

  const workKey = input.workKey;
  if (!("workKey" in input)) issues.push("work_key_missing");
  else if (!(typeof workKey === "string" && WORK_KEY.test(workKey))) issues.push("work_key_invalid");

  if (!isPositiveInteger(input.revision)) issues.push("revision_invalid");
  if (!isPositiveInteger(input.generation)) issues.push("generation_invalid");
  else if (isPositiveInteger(options.currentGeneration) &&
           input.generation !== options.currentGeneration) {
    issues.push("generation_not_current");
  }

  const assignmentMode = input.assignmentMode;
  if (!inList(assignmentMode, MANIFEST_V2_ASSIGNMENT_MODES)) issues.push("assignment_mode_invalid");

  // A v2 candidate is never executable, and it cannot declare its own
  // approval: both must be explicit and both must say "not yet".
  if (!("executable" in input)) issues.push("executable_missing");
  else if (input.executable !== false) issues.push("executable_claim_rejected");

  if (!("claimPath" in input)) issues.push("claim_path_missing");
  else if (input.claimPath !== MANIFEST_V2_CLAIM_PATH) issues.push("claim_path_invalid");

  if ("approvalRef" in input && input.approvalRef !== null) issues.push("approval_self_declared");

  const policyCap = input.policyMaxConcurrentClaims;
  if (!isPositiveInteger(policyCap)) issues.push("policy_max_concurrent_claims_invalid");

  // The required window set is server policy, read before any candidate
  // and never from the document. Without it nothing is evaluable.
  const quotaPolicy = readQuotaPolicy(options.quotaPolicy, issues);
  if (quotaPolicy === null || issues.length > 0) return invalid();

  const candidates = input.candidates;
  if (!Array.isArray(candidates) || candidates.length === 0) {
    issues.push("candidates_missing");
    return invalid();
  }

  const seen = new Set<string>();
  const decisions: ManifestV2CandidateDecision[] = [];
  const normalizedCandidates: ManifestV2NormalizedCandidate[] = [];
  let wellFormed = true;
  for (const raw of candidates) {
    const outcome = validateCandidate(raw, policyCap as number, quotaPolicy, seen, options);
    decisions.push(outcome.decision);
    if (outcome.decision.issues.length > 0) wellFormed = false;
    if (outcome.normalized) normalizedCandidates.push(outcome.normalized);
  }

  // Only well-formed snapshots can be compared; a defective document is
  // already unusable, so this never rescues or re-ranks anything.
  issues.push(...quotaSnapshotConsistencyIssues(normalizedCandidates));
  if (issues.length > 0) wellFormed = false;

  // One defect anywhere admits nobody, and a verdict must never say
  // `claimable: true` next to `valid: false`. A well-formed sibling that
  // would otherwise have claimed is told why it cannot.
  if (!wellFormed) {
    for (const decision of decisions) {
      if (decision.claimable) {
        decision.claimable = false;
        decision.reasons.push("document_invalid");
      }
    }
  }

  const claimable = wellFormed
    ? decisions.filter(decision => decision.claimable)
        .map(decision => decision.participantId as string)
    : [];

  return {
    executable: false,
    valid: wellFormed,
    issues,
    candidates: decisions,
    claimable,
    normalized: wellFormed
      ? {
          schemaVersion: MANIFEST_V2_SCHEMA_VERSION,
          workKey: workKey as string,
          revision: input.revision as number,
          generation: input.generation as number,
          assignmentMode: assignmentMode as ManifestV2AssignmentMode,
          executable: false,
          claimPath: MANIFEST_V2_CLAIM_PATH,
          policyMaxConcurrentClaims: policyCap as number,
          candidates: normalizedCandidates,
        }
      : null,
  };
}

function validateCandidate(
  raw: unknown,
  policyCap: number,
  policy: ReadonlyMap<string, readonly ManifestV2QuotaWindow[]>,
  seen: Set<string>,
  options: ManifestV2Options,
): CandidateOutcome {
  const issues: string[] = [];
  const empty = (participantId: string | null): CandidateOutcome => ({
    decision: {
      participantId,
      issues,
      reasons: [],
      claimable: false,
      requiresOperatorDecision: false,
      effectiveMaxConcurrentClaims: null,
      remainingClaims: null,
      requiredWindows: [],
      quotaWindows: [],
    },
    normalized: null,
  });

  if (!isObject(raw)) {
    issues.push("candidate_not_object");
    return empty(null);
  }
  issues.push(...unknownFields(raw, CANDIDATE_FIELDS, "candidate"));

  const participantId = typeof raw.participantId === "string" ? raw.participantId : null;
  if (!("participantId" in raw)) issues.push("participant_id_missing");
  else if (!(typeof raw.participantId === "string" && PARTICIPANT_ID.test(raw.participantId))) {
    issues.push("participant_id_invalid");
  } else if (seen.has(raw.participantId)) {
    issues.push("duplicate_candidate:" + raw.participantId);
  } else {
    seen.add(raw.participantId);
  }

  // Authority is explicit: a missing `authorized` is a defect, not false,
  // and a document never supplies it.
  if (!("authorized" in raw)) issues.push("authorized_missing");
  else if (typeof raw.authorized !== "boolean") issues.push("authorized_invalid");

  let candidateCap: number | null | undefined;
  if (!("maxConcurrentClaims" in raw)) issues.push("max_concurrent_claims_missing");
  else if (raw.maxConcurrentClaims === null) candidateCap = null;
  else if (isPositiveInteger(raw.maxConcurrentClaims)) candidateCap = raw.maxConcurrentClaims;
  else issues.push("max_concurrent_claims_invalid");

  if (!("activeClaims" in raw)) issues.push("active_claims_missing");
  else if (!isNonNegativeInteger(raw.activeClaims)) issues.push("active_claims_invalid");

  const actualExecutor = readExecutor(raw.actualExecutor, issues);
  // The required window set comes from the server policy for this
  // provider, never from the entry. A provider the policy does not
  // cover has no known binding windows, so it cannot claim.
  const requiredWindows = actualExecutor === null
    ? null
    : policy.get(actualExecutor.provider) ?? null;
  if (actualExecutor !== null && requiredWindows === null) {
    issues.push("quota_policy_provider_unsupported:" + actualExecutor.provider);
  }
  const quotas = readQuotas(raw.quotas, actualExecutor, requiredWindows, issues);

  const claimState = raw.claimState;
  if (!("claimState" in raw)) issues.push("claim_state_missing");
  else if (!inList(claimState, MANIFEST_V2_CLAIM_STATES)) issues.push("claim_state_invalid");

  // A v2 entry never auto-resumes. The declaration is explicit for the
  // states where a resume could be tempting; `true` is refused anywhere.
  if ("autoResume" in raw) {
    if (typeof raw.autoResume !== "boolean") issues.push("auto_resume_invalid");
    else if (raw.autoResume) issues.push("auto_resume_not_allowed");
  } else if (
    claimState === "interrupted_quota" || claimState === "interrupted_unknown" ||
    claimState === "superseded"
  ) {
    issues.push("auto_resume_missing");
  }

  if (issues.length > 0 || actualExecutor === null || quotas === null ||
      requiredWindows === null || candidateCap === undefined ||
      !isNonNegativeInteger(raw.activeClaims)) {
    return empty(participantId);
  }

  const effectiveCap = effectiveMaxConcurrentClaims(policyCap, candidateCap);
  if (effectiveCap === null) {
    // Unreachable while the policy cap is validated, kept fail-closed.
    issues.push("max_concurrent_claims_invalid");
    return empty(participantId);
  }
  const activeClaims = raw.activeClaims;
  const remainingClaims = effectiveCap - activeClaims;

  // Well-formed entry: now decide whether it may claim right now. Every
  // required window must pass on its own (AND), and each reports its own
  // reason. Low but positive quota is a soft signal for later ranking.
  const reasons: string[] = [];
  if (raw.authorized !== true) reasons.push("not_authorized");
  if (claimState !== "running") reasons.push("claim_state_" + String(claimState));
  const windowVerdicts = evaluateQuotaWindows(quotas, options);
  reasons.push(...windowVerdicts.reasons);
  if (remainingClaims <= 0) reasons.push("active_claims_at_cap");

  return {
    decision: {
      participantId: participantId as string,
      issues,
      reasons,
      claimable: reasons.length === 0,
      requiresOperatorDecision: windowVerdicts.requiresOperatorDecision,
      effectiveMaxConcurrentClaims: effectiveCap,
      remainingClaims,
      requiredWindows: [...requiredWindows],
      quotaWindows: windowVerdicts.windows,
    },
    normalized: {
      participantId: participantId as string,
      authorized: raw.authorized === true,
      maxConcurrentClaims: candidateCap,
      activeClaims,
      effectiveMaxConcurrentClaims: effectiveCap,
      remainingClaims,
      actualExecutor,
      quotas,
      requiredWindows: [...requiredWindows],
      claimState: claimState as ManifestV2ClaimState,
      autoResume: raw.autoResume === true,
      claimable: reasons.length === 0,
      requiresOperatorDecision: windowVerdicts.requiresOperatorDecision,
    },
  };
}

function readExecutor(value: unknown, issues: string[]): ManifestV2ActualExecutor | null {
  if (value === undefined || value === null) {
    issues.push("executor_missing");
    return null;
  }
  if (!isObject(value)) {
    issues.push("executor_invalid");
    return null;
  }
  issues.push(...unknownFields(value, EXECUTOR_FIELDS, "executor"));

  let provider: string | null = null;
  if (!(typeof value.provider === "string" && PROVIDER.test(value.provider))) {
    issues.push("executor_provider_invalid");
  } else if (SECRET_SHAPED.test(value.provider)) {
    issues.push("executor_provider_secret_shaped");
  } else provider = value.provider;

  let accountAlias: string | null = null;
  if (typeof value.accountAlias !== "string" || !ACCOUNT_ALIAS.test(value.accountAlias)) {
    issues.push("executor_alias_invalid");
  } else if (SECRET_SHAPED.test(value.accountAlias)) {
    issues.push("executor_alias_secret_shaped");
  } else accountAlias = value.accountAlias;

  let quotaGroupId: string | null = null;
  if (!(typeof value.quotaGroupId === "string" && QUOTA_GROUP_ID.test(value.quotaGroupId))) {
    issues.push("executor_quota_group_invalid");
  } else if (SECRET_SHAPED.test(value.quotaGroupId)) {
    issues.push("executor_quota_group_secret_shaped");
  } else quotaGroupId = value.quotaGroupId;

  let model: string | null = null;
  if (!isText(value.model)) issues.push("executor_model_invalid");
  else if (SECRET_SHAPED.test(value.model)) issues.push("executor_model_secret_shaped");
  else model = value.model;

  if (provider === null || accountAlias === null || quotaGroupId === null || model === null) {
    return null;
  }
  return { provider, accountAlias, quotaGroupId, model };
}

function readQuotas(
  value: unknown,
  executor: ManifestV2ActualExecutor | null,
  requiredWindows: readonly ManifestV2QuotaWindow[] | null,
  issues: string[],
): ManifestV2NormalizedQuota[] | null {
  const before = issues.length;
  if (value === undefined || value === null) {
    issues.push("quotas_missing");
    return null;
  }
  if (!Array.isArray(value) || value.length === 0) {
    issues.push("quotas_invalid");
    return null;
  }

  const quotas: ManifestV2NormalizedQuota[] = [];
  for (const entry of value) {
    const quota = readQuotaEntry(entry, executor, issues);
    if (quota !== null) quotas.push(quota);
  }

  // The window set must equal the server policy's set exactly. A
  // duplicate window is a defect whatever the policy says; missing,
  // extra and one-window-only sets are compared against the policy.
  const counts = new Map<ManifestV2QuotaWindow, number>();
  for (const quota of quotas) counts.set(quota.window, (counts.get(quota.window) ?? 0) + 1);
  for (const [window, count] of counts) {
    if (count > 1) issues.push("quota_window_duplicate:" + window);
  }

  // Only a fully well-formed entry list can be compared with the policy:
  // a malformed snapshot is already reported and must not also be
  // guessed at.
  if (requiredWindows !== null && quotas.length === value.length) {
    const supplied = [...counts.keys()];
    if (requiredWindows.length > 1 && supplied.length === 1) {
      issues.push("quota_single_window_bypass:" + supplied[0]);
    }
    for (const window of requiredWindows) {
      if (!counts.has(window)) issues.push("quota_window_missing:" + window);
    }
    for (const window of supplied) {
      if (!requiredWindows.includes(window)) issues.push("quota_window_not_required:" + window);
    }
  }

  if (issues.length > before) return null;

  // Canonical order: the policy's window order, whatever the input order
  // was, so two well-formed documents normalize identically.
  if (requiredWindows !== null) {
    quotas.sort((a, b) => requiredWindows.indexOf(a.window) - requiredWindows.indexOf(b.window));
  }
  return quotas;
}

/**
 * The AND evaluation over the required windows. Every window must be
 * `ok` with a positive remainder to claim; each window that is not says
 * so with its own code. `exhausted` is never reopened by time: when the
 * caller supplies `now` and `resetAt` has passed, the window stays
 * blocked and is flagged as needing a new observation.
 */
function evaluateQuotaWindows(
  quotas: readonly ManifestV2NormalizedQuota[],
  options: ManifestV2Options,
): {
  windows: ManifestV2QuotaWindowDecision[];
  reasons: string[];
  requiresOperatorDecision: boolean;
} {
  const now = isTimestamp(options.now) ? Date.parse(options.now) : null;
  const windows: ManifestV2QuotaWindowDecision[] = [];
  const reasons: string[] = [];
  let requiresOperatorDecision = false;
  for (const quota of quotas) {
    let blockReason: string | null = null;
    let operatorDecision = false;
    let requiresNewSnapshot = false;
    if (quota.effectiveStatus === "exhausted") {
      // A reset is not a promotion: the same exhausted snapshot stays a
      // block after `resetAt`; only a fresh `observedAt` can change it.
      blockReason = "quota_exhausted:" + quota.window;
      requiresNewSnapshot = now !== null && quota.resetAt !== null &&
        Date.parse(quota.resetAt) <= now;
    } else if (quota.effectiveStatus !== "ok") {
      if (options.allowQuotaUnknown === true) operatorDecision = true;
      else blockReason = "quota_" + quota.effectiveStatus + ":" + quota.window;
    }
    if (blockReason !== null) reasons.push(blockReason);
    if (requiresNewSnapshot) reasons.push("quota_reset_requires_new_snapshot:" + quota.window);
    if (operatorDecision) requiresOperatorDecision = true;
    windows.push({
      window: quota.window,
      status: quota.status,
      effectiveStatus: quota.effectiveStatus,
      remainingFraction: quota.remainingFraction,
      resetAt: quota.resetAt,
      blockReason,
      requiresNewSnapshot,
      requiresOperatorDecision: operatorDecision,
    });
  }
  return { windows, reasons, requiresOperatorDecision };
}

function readQuotaEntry(
  value: unknown,
  executor: ManifestV2ActualExecutor | null,
  issues: string[],
): ManifestV2NormalizedQuota | null {
  const before = issues.length;
  if (value === undefined || value === null) {
    issues.push("quota_entry_missing");
    return null;
  }
  if (!isObject(value)) {
    issues.push("quota_entry_invalid");
    return null;
  }
  issues.push(...unknownFields(value, QUOTA_FIELDS, "quota"));

  const quotaGroupId = value.quotaGroupId;
  let groupWellFormed = false;
  if (!(typeof quotaGroupId === "string" && QUOTA_GROUP_ID.test(quotaGroupId))) {
    issues.push("quota_group_invalid");
  } else if (SECRET_SHAPED.test(quotaGroupId)) {
    issues.push("quota_group_secret_shaped");
  } else groupWellFormed = true;
  if (!inList(value.window, MANIFEST_V2_QUOTA_WINDOWS)) issues.push("quota_window_invalid");
  const status = value.status;
  if (!inList(status, MANIFEST_V2_QUOTA_STATUSES)) issues.push("quota_status_invalid");
  if (!inList(value.source, MANIFEST_V2_QUOTA_SOURCES)) issues.push("quota_source_invalid");
  if (!(typeof value.snapshotId === "string" && SNAPSHOT_ID.test(value.snapshotId))) {
    issues.push("quota_snapshot_invalid");
  } else if (SECRET_SHAPED.test(value.snapshotId)) {
    issues.push("quota_snapshot_secret_shaped");
  }
  if (!isTimestamp(value.observedAt)) issues.push("quota_observed_at_invalid");
  if ("resetAt" in value && value.resetAt !== null && !isTimestamp(value.resetAt)) {
    issues.push("quota_reset_at_invalid");
  }

  // A fraction belongs only to `ok`/`exhausted`. Under unknown,
  // unsupported or stale it would be a guess, so it is a defect.
  const fraction = value.remainingFraction;
  if (status === "ok" || status === "exhausted") {
    if (!(typeof fraction === "number" && Number.isFinite(fraction) &&
          fraction >= 0 && fraction <= 1)) {
      issues.push("quota_remaining_fraction_invalid");
    } else if (status === "exhausted" && fraction !== 0) {
      issues.push("quota_remaining_fraction_invalid");
    }
  } else if ("remainingFraction" in value) {
    issues.push("quota_remaining_fraction_unexpected");
  }

  // A hard block must say when it is re-evaluated; a fresh zero counts
  // as exhausted even when the snapshot still calls itself `ok`.
  if ((status === "exhausted" || (status === "ok" && fraction === 0)) &&
      !isTimestamp(value.resetAt)) {
    issues.push("quota_reset_missing");
  }

  // The executor and the snapshot must describe the same quota group,
  // so a shared group cannot be counted twice under two ids. A group id
  // that is already a defect is reported once, not as a mismatch too.
  if (executor !== null && groupWellFormed &&
      quotaGroupId !== executor.quotaGroupId) {
    issues.push("quota_group_mismatch");
  }

  if (issues.length > before) return null;

  const normalizedStatus = status as ManifestV2QuotaStatus;
  const normalizedFraction = status === "ok" || status === "exhausted"
    ? (fraction as number)
    : null;
  return {
    quotaGroupId: quotaGroupId as string,
    window: value.window as ManifestV2QuotaWindow,
    status: normalizedStatus,
    effectiveStatus: normalizedStatus === "ok" && normalizedFraction === 0
      ? "exhausted"
      : normalizedStatus,
    remainingFraction: normalizedFraction,
    resetAt: isTimestamp(value.resetAt) ? value.resetAt : null,
    observedAt: value.observedAt as string,
    snapshotId: value.snapshotId as string,
    source: value.source as ManifestV2QuotaSource,
  };
}
