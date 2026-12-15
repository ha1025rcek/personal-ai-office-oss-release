// Run from the repository root with node --test test/eligibility.mjs
// Synthetic unit tests for the pure Task Pool eligibility evaluation
// (Task Pool step 2a, lobby #301). No Worker, D1 or network needed:
// the module under test is a pure function, and the dispatch import
// only proves the approved assigned-task path stays as it was.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createRequire } from "node:module";

const fromWrangler = createRequire(import.meta.resolve("wrangler"));
const { build } = fromWrangler("esbuild");

async function load(entry) {
  const { outputFiles } = await build({
    entryPoints: [entry], bundle: true, write: false, format: "esm", target: "es2022",
  });
  return import(
    "data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64")
  );
}

const { evaluateEligibility } = await load("src/eligibility.ts");
const { selectAssignee } = await load("src/dispatch.ts");

/** A sound open task; each test overrides only what it is about. */
const poolTask = (over = {}) => ({ assignmentMode: "open", ...over });
/** An authorized, available candidate with no declared limits. */
const candidate = (participantId, over = {}) => ({ participantId, authorized: true, ...over });
/** Deterministic evaluation at a fixed instant unless a test says otherwise. */
const evalAt = (task, candidates, options = {}) =>
  evaluateEligibility(task, candidates, { now: 1_000, ...options });
const reasonsFor = (result, participantId) =>
  result.decisions.find(d => d.participantId === participantId).reasons;

test("required capabilities are a hard filter; an unknown capability is unverified", () => {
  const r = evalAt(poolTask({ requiredCapabilities: ["code", "review"] }), [
    candidate("full", { capabilities: ["code", "review"] }),
    candidate("partial", { capabilities: ["code"] }),
    candidate("unknown"),
  ]);
  assert.equal(r.selected, "full");
  assert.deepEqual(r.ranked, ["full"]);
  assert.deepEqual(reasonsFor(r, "partial"), ["missing_capability:review"]);
  assert.deepEqual(reasonsFor(r, "unknown"), ["missing_capability:code,review"]);
  assert.deepEqual(r.rejected, [
    { participantId: "partial", reason: "missing_capability:review" },
    { participantId: "unknown", reason: "missing_capability:code,review" },
  ]);
});

test("role metadata alone never grants authority", () => {
  const task = poolTask({ eligibleRoles: ["reviewer"] });
  const r = evalAt(task, [
    candidate("role-only", { roles: ["reviewer"], authorized: false }),
    candidate("authorized", { roles: ["reviewer"] }),
  ]);
  assert.equal(r.selected, "authorized");
  assert.equal(r.decisions.find(d => d.participantId === "role-only").eligible, false);
  assert.deepEqual(reasonsFor(r, "role-only"), ["not_authorized", "role_metadata_not_authority"]);
  assert.deepEqual(reasonsFor(r, "authorized"), []);
});

test("a role filter matches but is not a permission check", () => {
  const r = evalAt(poolTask({ eligibleRoles: ["architect"] }), [
    candidate("dev", { roles: ["developer"], authorized: true }),
  ]);
  assert.equal(r.selected, null);
  assert.deepEqual(reasonsFor(r, "dev"), ["role_not_matched"]);
});

test("assigned mode admits only the designated assignee", () => {
  const r = evalAt(poolTask({ assignmentMode: "assigned", assignedParticipantId: "holder" }), [
    candidate("holder"),
    candidate("other"),
  ]);
  assert.equal(r.selected, "holder");
  assert.deepEqual(r.ranked, ["holder"]);
  assert.deepEqual(reasonsFor(r, "other"), ["assigned_to_other"]);
});

test("assigned mode without an assignee fails closed as a configuration error", () => {
  const r = evalAt(poolTask({ assignmentMode: "assigned" }), [candidate("anyone")]);
  assert.deepEqual(r.configurationIssues, ["assigned_participant_missing"]);
  assert.equal(r.selected, null);
  assert.deepEqual(r.ranked, []);
  assert.deepEqual(reasonsFor(r, "anyone"), ["task_configuration_invalid"]);
});

test("an unknown assignment mode fails closed instead of opening the task", () => {
  const r = evalAt(poolTask({ assignmentMode: "anybody" }), [candidate("anyone")]);
  assert.deepEqual(r.configurationIssues, ["assignment_mode_invalid"]);
  assert.equal(r.selected, null);
  assert.equal(r.decisions[0].eligible, false);
});

test("preferred grace keeps non-preferred candidates out until the deadline", () => {
  const task = poolTask({
    assignmentMode: "preferred",
    preferredParticipantIds: ["preferred"],
    preferredUntil: 2_000,
  });
  const during = evalAt(task, [candidate("preferred"), candidate("quick")], { now: 1_999 });
  assert.equal(during.selected, "preferred");
  assert.deepEqual(during.ranked, ["preferred"]);
  assert.equal(during.preferredGraceExpired, false);
  assert.deepEqual(reasonsFor(during, "quick"), ["preferred_grace_active"]);

  // The boundary is exclusive: now >= preferredUntil opens the task.
  const at = evalAt(task, [candidate("preferred"), candidate("quick")], { now: 2_000 });
  assert.equal(at.preferredGraceExpired, true);
  assert.deepEqual(at.ranked, ["preferred", "quick"]);
  assert.equal(at.selected, "preferred");
  // After grace nobody keeps a preferred rank, so the tie-break decides.
  assert.deepEqual(at.decisions.map(d => d.tier), [0, 0]);

  const after = evalAt(task, [candidate("preferred"), candidate("quick")], { now: 9_000 });
  assert.deepEqual(after.ranked, ["preferred", "quick"]);
});

test("preferred grace can be derived from createdAt + preferredGraceMs", () => {
  const task = poolTask({
    assignmentMode: "preferred",
    preferredParticipantIds: ["preferred"],
    createdAt: 100,
    preferredGraceMs: 50,
  });
  const during = evalAt(task, [candidate("other")], { now: 149 });
  assert.equal(during.preferredUntil, 150);
  assert.deepEqual(reasonsFor(during, "other"), ["preferred_grace_active"]);
  const after = evalAt(task, [candidate("other")], { now: 150 });
  assert.equal(after.preferredUntil, 150);
  assert.deepEqual(after.ranked, ["other"]);
  assert.deepEqual(after.decisions[0].reasons, []);
});

test("preferred mode without a preferred participant or deadline fails closed", () => {
  const noDeadline = evalAt(poolTask({
    assignmentMode: "preferred", preferredParticipantIds: ["preferred"],
  }), [candidate("preferred")]);
  assert.deepEqual(noDeadline.configurationIssues, ["preferred_until_missing"]);
  assert.equal(noDeadline.selected, null);

  const noPreferred = evalAt(poolTask({
    assignmentMode: "preferred", preferredUntil: 5_000,
  }), [candidate("someone")]);
  assert.deepEqual(noPreferred.configurationIssues, ["preferred_participants_missing"]);
  assert.equal(noPreferred.selected, null);
});

test("open mode admits every otherwise-eligible candidate in a stable order", () => {
  const r = evalAt(poolTask(), [candidate("b"), candidate("a")]);
  assert.deepEqual(r.ranked, ["a", "b"]);
  assert.equal(r.selected, "a");
  assert.deepEqual(r.rejected, []);
});

test("the concurrent claim cap rejects at the cap, not above it", () => {
  const r = evalAt(poolTask(), [
    candidate("free", { activeClaims: 1, maxConcurrentClaims: 2 }),
    candidate("full", { activeClaims: 2, maxConcurrentClaims: 2 }),
    candidate("uncapped", { activeClaims: 99 }),
  ]);
  assert.deepEqual(r.ranked, ["free", "uncapped"]);
  assert.deepEqual(reasonsFor(r, "full"), ["active_claims_at_cap"]);
});

test("an invalid claimMode fails closed instead of acting as assisted", () => {
  const task = poolTask({ requiredActions: ["merge"] });
  const candidates = [candidate("card", { approvalProfiles: { merge: "card_required" } })];
  // The same input is eligible on a real assisted claim...
  const assisted = evalAt(task, candidates, { claimMode: "assisted" });
  assert.deepEqual(assisted.ranked, ["card"]);
  // ...so an unknown mode must not be read as one: it admits nobody.
  const invalid = evalAt(task, candidates, { claimMode: "invalid_mode" });
  assert.deepEqual(invalid.configurationIssues, ["claim_mode_invalid"]);
  assert.equal(invalid.selected, null);
  assert.deepEqual(invalid.ranked, []);
  assert.deepEqual(reasonsFor(invalid, "card"), ["task_configuration_invalid"]);
  // Absent is still the autonomous default, which rejects card_required.
  const absent = evalAt(task, candidates);
  assert.deepEqual(reasonsFor(absent, "card"), ["action_card_required:merge"]);
});

test("a non-finite or negative task claim cap fails closed", () => {
  for (const cap of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
    const r = evalAt(poolTask({ maxConcurrentClaims: cap }), [candidate("a", { activeClaims: 0 })]);
    assert.deepEqual(r.configurationIssues, ["max_concurrent_claims_invalid"]);
    assert.equal(r.selected, null);
    assert.deepEqual(r.ranked, []);
    assert.deepEqual(r.decisions.map(d => d.eligible), [false]);
    assert.deepEqual(reasonsFor(r, "a"), ["task_configuration_invalid"]);
  }
  // A declared task default applies to candidates without their own cap,
  // and null means "no task default", never "invalid".
  const defaulted = evalAt(poolTask({ maxConcurrentClaims: 2 }), [
    candidate("free", { activeClaims: 1 }),
    candidate("full", { activeClaims: 2 }),
    candidate("override", { activeClaims: 2, maxConcurrentClaims: 3 }),
  ]);
  assert.deepEqual(defaulted.ranked, ["free", "override"]);
  assert.deepEqual(reasonsFor(defaulted, "full"), ["active_claims_at_cap"]);
  const noDefault = evalAt(poolTask({ maxConcurrentClaims: null }), [
    candidate("uncapped", { activeClaims: 99 }),
  ]);
  assert.deepEqual(noDefault.configurationIssues, []);
  assert.deepEqual(noDefault.ranked, ["uncapped"]);
});

test("a candidate's non-finite or negative claim counters make it ineligible", () => {
  const r = evalAt(poolTask(), [
    candidate("cap-nan", { maxConcurrentClaims: Number.NaN }),
    candidate("cap-negative", { maxConcurrentClaims: -2, activeClaims: 0 }),
    candidate("active-nan", { activeClaims: Number.NaN }),
    candidate("active-negative", { activeClaims: -1, maxConcurrentClaims: 5 }),
    candidate("ready", { activeClaims: 0, maxConcurrentClaims: 5 }),
  ]);
  assert.deepEqual(r.ranked, ["ready"]);
  assert.deepEqual(reasonsFor(r, "cap-nan"), ["max_concurrent_claims_invalid"]);
  assert.deepEqual(reasonsFor(r, "cap-negative"), ["max_concurrent_claims_invalid"]);
  assert.deepEqual(reasonsFor(r, "active-nan"), ["active_claims_invalid"]);
  assert.deepEqual(reasonsFor(r, "active-negative"), ["active_claims_invalid"]);
  // A NaN cap is not "uncapped": it cannot admit anyone, so it never
  // masks an over-cap count either.
  assert.equal(r.decisions.find(d => d.participantId === "cap-nan").eligible, false);
});

test("an unavailable action blocks a candidate in every claim mode", () => {
  const task = poolTask({ requiredActions: ["deploy"] });
  const profiles = { deploy: "unavailable" };
  const autonomous = evalAt(task, [candidate("a", { approvalProfiles: profiles })]);
  assert.deepEqual(reasonsFor(autonomous, "a"), ["action_unavailable:deploy"]);
  const assisted = evalAt(task, [candidate("a", { approvalProfiles: profiles })], {
    claimMode: "assisted", allowUnverified: true,
  });
  assert.deepEqual(reasonsFor(assisted, "a"), ["action_unavailable:deploy"]);
});

test("an autonomous claim rejects card_required, unverified and unprofiled actions", () => {
  const task = poolTask({ requiredActions: ["branch", "merge", "deploy"] });
  const r = evalAt(task, [
    candidate("ok", { approvalProfiles: { branch: "autonomous", merge: "autonomous", deploy: "autonomous" } }),
    candidate("card", { approvalProfiles: { branch: "autonomous", merge: "card_required", deploy: "autonomous" } }),
    candidate("unverified", { approvalProfiles: { branch: "autonomous", merge: "unverified", deploy: "autonomous" } }),
    candidate("unprofiled", { approvalProfiles: { branch: "autonomous", deploy: "autonomous" } }),
  ]);
  assert.deepEqual(r.ranked, ["ok"]);
  assert.deepEqual(reasonsFor(r, "card"), ["action_card_required:merge"]);
  assert.deepEqual(reasonsFor(r, "unverified"), ["action_unverified:merge"]);
  // A missing profile is unverified, never autonomous.
  assert.deepEqual(reasonsFor(r, "unprofiled"), ["action_unverified:merge"]);
});

test("an assisted claim may take card_required but ranks it below autonomous work", () => {
  const task = poolTask({ requiredActions: ["merge"] });
  const candidates = [
    candidate("aaa-card", { approvalProfiles: { merge: "card_required" } }),
    candidate("zzz-auto", { approvalProfiles: { merge: "autonomous" } }),
  ];
  const r = evalAt(task, candidates, { claimMode: "assisted" });
  assert.deepEqual(r.ranked, ["zzz-auto", "aaa-card"]);
  assert.equal(r.selected, "zzz-auto");
  const card = r.decisions.find(d => d.participantId === "aaa-card");
  assert.equal(card.eligible, true);
  assert.equal(card.requiresApproval, true);
  assert.equal(card.tier, 1);
  assert.equal(r.decisions.find(d => d.participantId === "zzz-auto").tier, 0);

  // Without the autonomy preference the deterministic id order wins.
  const equal = evalAt(task, candidates, { claimMode: "assisted", preferAutonomous: false });
  assert.deepEqual(equal.ranked, ["aaa-card", "zzz-auto"]);
  assert.equal(equal.decisions.find(d => d.participantId === "aaa-card").tier, 0);
});

test("an assisted claim still fails closed on unverified unless explicitly allowed", () => {
  const task = poolTask({ requiredActions: ["merge"] });
  const candidates = [candidate("u", { approvalProfiles: { merge: "unverified" } })];
  const strict = evalAt(task, candidates, { claimMode: "assisted" });
  assert.deepEqual(reasonsFor(strict, "u"), ["action_unverified:merge"]);
  const allowed = evalAt(task, candidates, { claimMode: "assisted", allowUnverified: true });
  assert.deepEqual(allowed.ranked, ["u"]);
  assert.equal(allowed.decisions[0].requiresVerification, true);
  assert.deepEqual(allowed.decisions[0].reasons, []);
});

test("requireAutonomous wins over an assisted claim mode", () => {
  const task = poolTask({ requiredActions: ["merge"] });
  const candidates = [candidate("a", { approvalProfiles: { merge: "card_required" } })];
  const r = evalAt(task, candidates, {
    claimMode: "assisted", requireAutonomous: true, allowUnverified: true,
  });
  assert.deepEqual(reasonsFor(r, "a"), ["action_card_required:merge"]);
  assert.equal(r.selected, null);
  // Default is autonomous with no option at all.
  const implicit = evalAt(task, candidates);
  assert.deepEqual(reasonsFor(implicit, "a"), ["action_card_required:merge"]);
});

test("an unknown approval profile value is not treated as autonomous", () => {
  const task = poolTask({ requiredActions: ["merge"] });
  const r = evalAt(task, [candidate("a", { approvalProfiles: { merge: "probably-fine" } })], {
    claimMode: "assisted", allowUnverified: true,
  });
  assert.deepEqual(reasonsFor(r, "a"), ["action_profile_invalid:merge"]);
  assert.equal(r.selected, null);
});

test("no required actions means no approval constraint", () => {
  const r = evalAt(poolTask(), [candidate("a")]);
  assert.deepEqual(r.ranked, ["a"]);
  assert.equal(r.decisions[0].requiresApproval, false);
});

test("reviewer separation excludes the author and the declared executors", () => {
  const r = evalAt(poolTask({
    authorId: "author",
    excludedParticipantIds: ["claimer", "proxy"],
  }), [candidate("author"), candidate("claimer"), candidate("proxy"), candidate("reviewer")]);
  assert.deepEqual(r.ranked, ["reviewer"]);
  assert.deepEqual(reasonsFor(r, "author"), ["author_excluded"]);
  assert.deepEqual(reasonsFor(r, "claimer"), ["reviewer_excluded"]);
  assert.deepEqual(reasonsFor(r, "proxy"), ["reviewer_excluded"]);
});

test("inactive or quota-exhausted candidates are filtered", () => {
  const r = evalAt(poolTask(), [
    candidate("offline", { available: false }),
    candidate("no-quota", { quotaHeadroom: false }),
    candidate("ready", { available: true, quotaHeadroom: true }),
  ]);
  assert.deepEqual(r.ranked, ["ready"]);
  assert.deepEqual(reasonsFor(r, "offline"), ["unavailable"]);
  assert.deepEqual(reasonsFor(r, "no-quota"), ["no_quota_headroom"]);
});

test("every failed check is reported, not only the first", () => {
  const r = evalAt(poolTask({
    requiredCapabilities: ["code"],
    requiredActions: ["merge"],
    eligibleRoles: ["reviewer"],
    authorId: "all-bad",
  }), [candidate("all-bad", {
    authorized: false,
    roles: ["reviewer"],
    available: false,
    quotaHeadroom: false,
    activeClaims: 1,
    maxConcurrentClaims: 1,
    approvalProfiles: { merge: "unavailable" },
  })]);
  assert.deepEqual(reasonsFor(r, "all-bad"), [
    "author_excluded",
    "not_authorized",
    "role_metadata_not_authority",
    "missing_capability:code",
    "unavailable",
    "no_quota_headroom",
    "active_claims_at_cap",
    "action_unavailable:merge",
  ]);
  assert.equal(r.rejected[0].reason, "author_excluded");
});

test("evaluation is deterministic and independent of candidate order", () => {
  const task = poolTask({ assignmentMode: "open", requiredCapabilities: ["code"] });
  const candidates = [
    candidate("b", { capabilities: ["code"] }),
    candidate("a", { capabilities: ["code"] }),
    candidate("c", { capabilities: [] }),
  ];
  const first = evalAt(task, candidates);
  const again = evalAt(task, candidates);
  assert.deepEqual(first, again);
  const shuffled = evalAt(task, [candidates[2], candidates[0], candidates[1]]);
  assert.deepEqual(shuffled.ranked, first.ranked);
  assert.deepEqual(shuffled.selected, first.selected);
  assert.deepEqual(
    shuffled.decisions.map(d => [d.participantId, d.eligible, d.reasons]),
    [candidates[2], candidates[0], candidates[1]]
      .map(c => [c.participantId,
        first.decisions.find(d => d.participantId === c.participantId).eligible,
        first.decisions.find(d => d.participantId === c.participantId).reasons]),
  );
});

test("the evaluation never mutates the task, candidates or options", () => {
  const deepFreeze = value => {
    if (value && typeof value === "object") {
      for (const inner of Object.values(value)) deepFreeze(inner);
      Object.freeze(value);
    }
    return value;
  };
  const task = deepFreeze(poolTask({
    assignmentMode: "preferred",
    preferredParticipantIds: ["p"],
    preferredUntil: 2_000,
    requiredCapabilities: ["code"],
    requiredActions: ["merge"],
    excludedParticipantIds: ["x"],
  }));
  const candidates = deepFreeze([
    candidate("p", { capabilities: ["code"], approvalProfiles: { merge: "autonomous" } }),
    candidate("x", { capabilities: ["code"], approvalProfiles: { merge: "card_required" } }),
  ]);
  const options = deepFreeze({ now: 1_500, claimMode: "assisted" });
  assert.equal(evaluateEligibility(task, candidates, options).selected, "p");
});

test("an empty candidate list selects nobody and reports no errors", () => {
  const r = evalAt(poolTask(), []);
  assert.equal(r.selected, null);
  assert.deepEqual(r.ranked, []);
  assert.deepEqual(r.decisions, []);
  assert.deepEqual(r.rejected, []);
  assert.deepEqual(r.configurationIssues, []);
});

test("a non-finite evaluation time is a configuration error, never 'now'", () => {
  const r = evaluateEligibility(poolTask(), [candidate("a")], { now: Number.NaN });
  assert.deepEqual(r.configurationIssues, ["now_invalid"]);
  assert.equal(r.selected, null);

  // Several defects are all reported, in evaluation order.
  const both = evaluateEligibility(poolTask({ maxConcurrentClaims: Number.NaN }), [candidate("a")], {
    now: Number.NaN, claimMode: "nope",
  });
  assert.deepEqual(both.configurationIssues, [
    "now_invalid", "claim_mode_invalid", "max_concurrent_claims_invalid",
  ]);
  assert.equal(both.selected, null);
});

test("the approved assigned-task path (selectAssignee) is unchanged", () => {
  const picked = selectAssignee([
    { participantId: "x", authorized: true, capabilities: ["code"], available: true },
    { participantId: "y", authorized: false, capabilities: ["code"], available: true },
    { participantId: "z", authorized: true, capabilities: [], available: true },
  ], ["code"]);
  assert.equal(picked.selected, "x");
  assert.deepEqual(picked.rejected, [
    { participantId: "y", reason: "not_authorized" },
    { participantId: "z", reason: "missing_capability:code" },
  ]);
  assert.equal(selectAssignee([], []).selected, null);
});
