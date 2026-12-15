/** Task Pool eligibility: a pure, deterministic decision function for
 * the pull pool (Task Pool step 2a; lobby #301, design #266/#268/
 * #278/#281/#283).
 *
 * This module answers one question per candidate — may this
 * participant claim this pool task right now? — and nothing else. It
 * creates no task, approval, claim or delivery; it touches no DB, HTTP
 * route or manifest, and it is not wired into the approved assigned
 * task path. Manifest v1 assignment and `selectAssignee` keep their
 * current behaviour, so merging this changes no runtime decision.
 *
 * It is meant to be the hard-filter layer a later atomic eligible
 * claim step can call inside its single `UPDATE ... RETURNING`. It
 * keeps `selectAssignee`'s vocabulary (`authorized`, verified
 * capabilities, availability, quota headroom) and adds the dimensions
 * that function does not model: assignment mode with a preferred
 * grace deadline, a per-agent concurrent claim cap, reviewer
 * separation, and action-level approval profiles.
 *
 * Fail-closed rules (each is a reason code the caller can assert on):
 * - Authority is explicit (`authorized`); role metadata only matches,
 *   it never grants (`role_metadata_not_authority` documents the
 *   rejection, it is not an alternate path).
 * - An unknown capability is unverified, not free skill, so it fails a
 *   required-capability filter.
 * - A required action without a verified approval profile is treated
 *   as `unverified`, never as `autonomous`.
 * - An autonomous claim rejects `card_required` and `unverified`; an
 *   assisted claim may take `card_required` (flagged, and ranked below
 *   autonomous candidates while one exists) but still rejects
 *   `unverified` unless the caller explicitly allows it.
 * - `unavailable` is ineligible in every claim mode, and an invalid or
 *   unbounded task configuration makes everyone ineligible instead of
 *   defaulting to open.
 * - An unknown `claimMode` (or a declared claim cap / active count that
 *   is not a finite non-negative number) is a defect, never a quiet
 *   fallback to `autonomous`, `assisted` or "uncapped".
 */

/** Verified, action-level approval profile for one participant. */
export type ApprovalProfile =
  /** Runs without a human approval card today (verified). */
  | "autonomous"
  /** Runs, but a platform approval card is required (verified). */
  | "card_required"
  /** Not yet verified for this action; must not be assumed autonomous. */
  | "unverified"
  /** Cannot be executed by this participant right now. */
  | "unavailable";

/** How a pool task is offered. */
export type AssignmentMode = "open" | "preferred" | "assigned";

/** `autonomous` claims need no human approval card; `assisted` may use one. */
export type ClaimMode = "autonomous" | "assisted";

/** The pool-task side of the decision. Role metadata here matches only. */
export interface EligibilityTask {
  assignmentMode: AssignmentMode;
  /** Hard matching filter. Matching a role never substitutes for `authorized`. */
  eligibleRoles?: readonly string[];
  /** Verified capabilities the work needs. */
  requiredCapabilities?: readonly string[];
  /** Action keys the work will perform; each candidate's profile decides them. */
  requiredActions?: readonly string[];
  /** The designated assignee, required when `assignmentMode` is `assigned`. */
  assignedParticipantId?: string;
  /** Participants offered the task during the preferred grace window. */
  preferredParticipantIds?: readonly string[];
  /** Grace deadline in epoch milliseconds; `now >= preferredUntil` opens the task. */
  preferredUntil?: number;
  /** Alternative to `preferredUntil`: `createdAt + preferredGraceMs`. */
  preferredGraceMs?: number;
  /** Task creation time in epoch milliseconds, used with `preferredGraceMs`. */
  createdAt?: number;
  /** Author/creator id, excluded from claiming so cross-review stays separate. */
  authorId?: string;
  /** Claimer and proxy-executor ids excluded from claiming (reviewer separation). */
  excludedParticipantIds?: readonly string[];
  /**
   * Default per-agent concurrent claim cap for this task. A candidate
   * that declares its own `maxConcurrentClaims` overrides it; `null` or
   * absent means the task sets no default. A declared value that is not
   * a finite non-negative number makes the task defective, so everyone
   * is ineligible instead of running uncapped.
   */
  maxConcurrentClaims?: number | null;
}

/** The participant side of the decision, all verified by the caller. */
export interface EligibilityCandidate {
  participantId: string;
  /**
   * Permission gate evaluated server-side before eligibility: verified
   * independent identity, membership and a current agent mapping whose
   * BOUND/currentAuthorization predicates hold for this work. A mention,
   * a relayed request or a role never sets this.
   */
  authorized: boolean;
  /** Role metadata for matching only. Never authority. */
  roles?: readonly string[];
  /** Verified capabilities. Unknown is unverified, so it fails a required filter. */
  capabilities?: readonly string[];
  /** Inside its availability window with a fresh heartbeat (default true). */
  available?: boolean;
  /** `false` when the runner reports no quota headroom. */
  quotaHeadroom?: boolean;
  /**
   * Current in-progress claims held by this participant (default 0). A
   * declared value that is not a finite non-negative number makes this
   * candidate ineligible (`active_claims_invalid`).
   */
  activeClaims?: number;
  /**
   * Per-agent concurrent claim cap; absent or `null` means the task
   * default applies, and no task default means uncapped. A declared value
   * that is not a finite non-negative number makes this candidate
   * ineligible (`max_concurrent_claims_invalid`), never uncapped.
   */
  maxConcurrentClaims?: number | null;
  /** Action key → verified approval profile. A missing key is unverified. */
  approvalProfiles?: Readonly<Record<string, ApprovalProfile>>;
}

/** Caller-supplied, explicit evaluation inputs. */
export interface EligibilityOptions {
  /** Evaluation time in epoch milliseconds. Required, so results are reproducible. */
  now: number;
  /**
   * Claim path being evaluated. Defaults to `autonomous` (fail-closed) only
   * when it is absent; any other value than `autonomous` / `assisted` is
   * invalid and makes everyone ineligible (`claim_mode_invalid`).
   */
  claimMode?: ClaimMode;
  /**
   * Explicit form of `claimMode: "autonomous"`: no required action may
   * be `card_required` or `unverified`. When set it wins over
   * `claimMode`, so a caller that knows it needs unattended execution
   * cannot be widened by also passing `claimMode: "assisted"`.
   */
  requireAutonomous?: boolean;
  /**
   * Assisted claims only: allow a required action whose profile is
   * `unverified`. Defaults to false; the result then flags
   * `requiresVerification` instead of assuming autonomy.
   */
  allowUnverified?: boolean;
  /**
   * Assisted claims only: rank `card_required` candidates below
   * autonomous ones. Defaults to true; the flag is still reported.
   */
  preferAutonomous?: boolean;
}

/** One candidate's decision. */
export interface EligibilityDecision {
  participantId: string;
  eligible: boolean;
  /** Every failed check in evaluation order; the first is the deciding reason. */
  reasons: string[];
  /** Priority tier, lower is better (0 = fully autonomous, 1 = needs an approval card). */
  tier: number;
  /** Some required action is `card_required` (assisted claim only). */
  requiresApproval: boolean;
  /** Some required action is `unverified` and the caller explicitly allowed it. */
  requiresVerification: boolean;
}

/** The whole evaluation: a mirror of `selectAssignee`'s shape plus reasons. */
export interface EligibilityEvaluation {
  /** Eligible participants, best first, with a deterministic id tie-break. */
  ranked: string[];
  /** `ranked[0]`, or null when nobody is eligible. */
  selected: string | null;
  /** One decision per input candidate, in input order. */
  decisions: EligibilityDecision[];
  /** The deciding reason for each ineligible candidate, alias of `selectAssignee`. */
  rejected: Array<{ participantId: string; reason: string }>;
  /** Task-level defects that made everyone ineligible; empty when the task is sound. */
  configurationIssues: string[];
  /** Effective grace deadline, or null when the mode is not `preferred`. */
  preferredUntil: number | null;
  /** True when the preferred grace window is over (always true off `preferred`). */
  preferredGraceExpired: boolean;
}

/** Code-unit order, so the tie-break does not depend on a locale. */
function compareParticipantIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function evaluateEligibility(
  task: EligibilityTask,
  candidates: readonly EligibilityCandidate[],
  options: EligibilityOptions,
): EligibilityEvaluation {
  const now = options.now;
  const configurationIssues: string[] = [];
  if (typeof now !== "number" || !Number.isFinite(now)) configurationIssues.push("now_invalid");

  // An unknown claim mode must not fall back to `autonomous` (which would
  // widen nothing) or to `assisted` (which would admit `card_required`
  // candidates). It is a caller defect: fail closed.
  const declaredClaimMode: unknown = options.claimMode;
  if (
    declaredClaimMode !== undefined &&
    declaredClaimMode !== "autonomous" &&
    declaredClaimMode !== "assisted"
  ) {
    configurationIssues.push("claim_mode_invalid");
  }
  const claimMode: ClaimMode = declaredClaimMode === "assisted" ? "assisted" : "autonomous";
  const requireAutonomous = options.requireAutonomous ?? claimMode === "autonomous";
  const allowUnverified = options.allowUnverified === true;
  const preferAutonomous = options.preferAutonomous !== false;

  // A declared task-wide claim cap that is not a finite non-negative
  // number is a task defect: it must not silently become "uncapped".
  const declaredTaskCap: unknown = task.maxConcurrentClaims;
  let taskCap: number | null = null;
  if (declaredTaskCap !== undefined && declaredTaskCap !== null) {
    if (
      typeof declaredTaskCap === "number" &&
      Number.isFinite(declaredTaskCap) &&
      declaredTaskCap >= 0
    ) {
      taskCap = declaredTaskCap;
    } else {
      configurationIssues.push("max_concurrent_claims_invalid");
    }
  }

  const mode = task.assignmentMode;
  if (mode !== "open" && mode !== "preferred" && mode !== "assigned") {
    configurationIssues.push("assignment_mode_invalid");
  }
  if (mode === "assigned" && !task.assignedParticipantId) {
    configurationIssues.push("assigned_participant_missing");
  }

  const preferredIds = task.preferredParticipantIds ?? [];
  let preferredUntil: number | null = null;
  let preferredGraceExpired = mode !== "preferred";
  if (mode === "preferred") {
    if (typeof task.preferredUntil === "number" && Number.isFinite(task.preferredUntil)) {
      preferredUntil = task.preferredUntil;
    } else if (
      typeof task.preferredGraceMs === "number" && Number.isFinite(task.preferredGraceMs) &&
      typeof task.createdAt === "number" && Number.isFinite(task.createdAt)
    ) {
      preferredUntil = task.createdAt + task.preferredGraceMs;
    }
    if (preferredIds.length === 0) configurationIssues.push("preferred_participants_missing");
    if (preferredUntil === null) configurationIssues.push("preferred_until_missing");
    if (preferredUntil !== null && Number.isFinite(now)) {
      preferredGraceExpired = now >= preferredUntil;
    }
  }

  if (configurationIssues.length > 0) {
    // A defective task admits nobody: never fall back to "open".
    const decisions: EligibilityDecision[] = candidates.map(candidate => ({
      participantId: candidate.participantId,
      eligible: false,
      reasons: ["task_configuration_invalid"],
      tier: 0,
      requiresApproval: false,
      requiresVerification: false,
    }));
    return {
      ranked: [],
      selected: null,
      decisions,
      rejected: decisions.map(d => ({ participantId: d.participantId, reason: d.reasons[0] })),
      configurationIssues,
      preferredUntil,
      preferredGraceExpired,
    };
  }

  const eligibleRoles = task.eligibleRoles ?? [];
  const requiredCapabilities = task.requiredCapabilities ?? [];
  const requiredActions = task.requiredActions ?? [];
  const excludedIds = task.excludedParticipantIds ?? [];

  const decisions: EligibilityDecision[] = candidates.map(candidate => {
    const reasons: string[] = [];
    const participantId = candidate.participantId;
    const roles = candidate.roles ?? [];
    const capabilities = candidate.capabilities ?? [];

    // 1. Assignment mode. The mode decides who is offered the task;
    //    the approval profile below still decides who may take it.
    //    During a preferred grace only preferred candidates survive this
    //    gate, so the mode needs no numeric rank of its own.
    if (mode === "assigned") {
      if (participantId !== task.assignedParticipantId) reasons.push("assigned_to_other");
    } else if (mode === "preferred") {
      const preferred = preferredIds.includes(participantId);
      if (!preferredGraceExpired && !preferred) reasons.push("preferred_grace_active");
    }

    // 2. Reviewer separation, before ranking so a fast reviewer cannot
    //    claim its own work or the author's.
    if (task.authorId !== undefined && task.authorId === participantId) {
      reasons.push("author_excluded");
    }
    if (excludedIds.includes(participantId)) reasons.push("reviewer_excluded");

    // 3. Authority is explicit. A matching role is never permission,
    //    which the second reason records for audits.
    const roleMatched = eligibleRoles.length === 0 || roles.some(r => eligibleRoles.includes(r));
    if (candidate.authorized !== true) {
      reasons.push("not_authorized");
      if (eligibleRoles.length > 0 && roleMatched) reasons.push("role_metadata_not_authority");
    }
    if (!roleMatched) reasons.push("role_not_matched");

    // 4. Verified capabilities: an unknown capability is unverified.
    const missing = requiredCapabilities.filter(cap => !capabilities.includes(cap));
    if (missing.length > 0) reasons.push("missing_capability:" + missing.join(","));

    // 5. Availability, quota and the per-agent concurrent claim cap. A
    //    declared cap or count that is not a finite non-negative number
    //    is a defect, never "uncapped" and never "zero claims".
    if (candidate.available === false) reasons.push("unavailable");
    if (candidate.quotaHeadroom === false) reasons.push("no_quota_headroom");
    const declaredCap: unknown = candidate.maxConcurrentClaims;
    let cap: number | null = null;
    if (declaredCap !== undefined && declaredCap !== null) {
      if (typeof declaredCap === "number" && Number.isFinite(declaredCap) && declaredCap >= 0) {
        cap = declaredCap;
      } else {
        reasons.push("max_concurrent_claims_invalid");
      }
    } else if (taskCap !== null) {
      cap = taskCap;
    }
    const declaredActiveClaims: unknown = candidate.activeClaims;
    let activeClaims = 0;
    let activeClaimsValid = true;
    if (declaredActiveClaims !== undefined) {
      if (
        typeof declaredActiveClaims === "number" &&
        Number.isFinite(declaredActiveClaims) &&
        declaredActiveClaims >= 0
      ) {
        activeClaims = declaredActiveClaims;
      } else {
        activeClaimsValid = false;
        reasons.push("active_claims_invalid");
      }
    }
    if (activeClaimsValid && cap !== null && activeClaims >= cap) {
      reasons.push("active_claims_at_cap");
    }

    // 6. Action-level approval profiles for the claim path being
    //    evaluated. `unavailable` blocks everywhere; `unverified` and
    //    `card_required` depend on how much autonomy the claim needs.
    let requiresApproval = false;
    let requiresVerification = false;
    for (const action of requiredActions) {
      const profile = candidate.approvalProfiles?.[action];
      if (profile === "unavailable") {
        reasons.push("action_unavailable:" + action);
      } else if (profile === undefined || profile === "unverified") {
        if (requireAutonomous || !allowUnverified) {
          reasons.push("action_unverified:" + action);
        } else {
          requiresVerification = true;
        }
      } else if (profile === "card_required") {
        if (requireAutonomous) reasons.push("action_card_required:" + action);
        else requiresApproval = true;
      } else if (profile !== "autonomous") {
        // Unknown profile value: not verified, so not autonomous.
        reasons.push("action_profile_invalid:" + action);
      }
    }

    const approvalTier = preferAutonomous && requiresApproval ? 1 : 0;
    return {
      participantId,
      eligible: reasons.length === 0,
      reasons,
      tier: approvalTier,
      requiresApproval,
      requiresVerification,
    };
  });

  const ranked = decisions
    .filter(d => d.eligible)
    .sort((a, b) => a.tier - b.tier || compareParticipantIds(a.participantId, b.participantId))
    .map(d => d.participantId);

  return {
    ranked,
    selected: ranked[0] ?? null,
    decisions,
    rejected: decisions
      .filter(d => !d.eligible)
      .map(d => ({ participantId: d.participantId, reason: d.reasons[0] })),
    configurationIssues,
    preferredUntil,
    preferredGraceExpired,
  };
}
