// Run from the repository root with node --test test/manifest-v2.mjs
// Synthetic unit tests for the pure Task Pool manifest v2 candidate
// validation (Task Pool step 2b; lobby #310/#323/#335), extended for the
// multi-window quota contract of #342/#344/#347/#348. No Worker, D1 or
// network needed: the module under test is a pure function. The v1
// imports only prove the approved v1 manifest and digest path stay as
// they were.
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

const {
  validateManifestV2, effectiveMaxConcurrentClaims,
  MANIFEST_V2_SCHEMA_VERSION, MANIFEST_V2_CLAIM_PATH,
} = await load("src/manifest-v2.ts");
const { validateManifest, digest, APPROVED_POLICY_COMMIT } = await load("src/os.ts");

/** The server's own window policy: `agent-b` accounts bind on `5h` alone. */
const POLICY_5H = { providers: { "agent-b": ["5h"] } };
/** An Anthropic-style plan that binds on two windows at once. */
const POLICY_5H_WEEKLY = { providers: { "agent-b": ["5h", "weekly"] } };

/** Drop a field entirely: `undefined` in an object still counts as declared. */
const omit = (value, ...keys) =>
  Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key)));

/**
 * One quota snapshot. Passing `remainingFraction: undefined` removes the
 * field, which is what `unknown`/`unsupported`/`stale` require.
 */
const snap = (window, over = {}) => {
  const quota = {
    quotaGroupId: "agent-b-free",
    window,
    status: "ok",
    remainingFraction: 0.7,
    observedAt: "2026-12-14T07:00:00Z",
    snapshotId: `snap-${window}`,
    source: "official_cli",
    ...over,
  };
  return quota.remainingFraction === undefined ? omit(quota, "remainingFraction") : quota;
};
const bothWindows = (fiveOver = {}, weekOver = {}) => [snap("5h", fiveOver), snap("weekly", weekOver)];

/** A sound candidate entry; each test overrides only what it is about. */
const entry = (participantId, over = {}) => ({
  participantId,
  authorized: true,
  maxConcurrentClaims: null,
  activeClaims: 0,
  actualExecutor: {
    provider: "agent-b",
    accountAlias: "agent-b-02-office",
    quotaGroupId: "agent-b-free",
    model: "agent-b-1",
  },
  quotas: [snap("5h")],
  claimState: "running",
  autoResume: false,
  ...over,
});

/** An entry whose executor and snapshots sit in one quota group. */
const inGroup = (participantId, group, windows = ["5h"], perWindow = {}, over = {}) => entry(participantId, {
  actualExecutor: { ...entry(participantId).actualExecutor, quotaGroupId: group },
  quotas: windows.map(window => snap(window, {
    quotaGroupId: group,
    snapshotId: `snap-${group}-${window}`,
    ...(perWindow[window] ?? {}),
  })),
  ...over,
});

/** A sound v2 candidate document; each test overrides only what it is about. */
const doc = (over = {}) => ({
  schemaVersion: MANIFEST_V2_SCHEMA_VERSION,
  workKey: "office:task-pool:manifest-v2-validation",
  revision: 1,
  generation: 3,
  assignmentMode: "open",
  executable: false,
  claimPath: MANIFEST_V2_CLAIM_PATH,
  policyMaxConcurrentClaims: 2,
  candidates: [entry("agent-b-02")],
  ...over,
});

/** The server policy is caller input, so every check supplies one. */
const check = (input, options = {}) =>
  validateManifestV2(input, { quotaPolicy: POLICY_5H, ...options });
const decisionFor = (result, participantId) =>
  result.candidates.find(d => d.participantId === participantId);

test("a sound v2 candidate normalizes and is never executable", () => {
  const r = check(doc());
  assert.deepEqual(r.issues, []);
  assert.equal(r.valid, true);
  assert.equal(r.executable, false);
  assert.deepEqual(r.claimable, ["agent-b-02"]);
  assert.equal(r.normalized.executable, false);
  assert.equal(r.normalized.claimPath, "v1_approval");
  assert.equal(r.normalized.approvalRef, undefined);
  assert.equal(r.normalized.workKey, "office:task-pool:manifest-v2-validation");
  const normalized = r.normalized.candidates[0];
  assert.equal(normalized.authorized, true);
  assert.equal(normalized.effectiveMaxConcurrentClaims, 2);
  assert.equal(normalized.remainingClaims, 2);
  assert.deepEqual(normalized.requiredWindows, ["5h"]);
  assert.equal(normalized.quotas.length, 1);
  assert.equal(normalized.quotas[0].window, "5h");
  assert.equal(normalized.quotas[0].status, "ok");
  assert.equal(normalized.quotas[0].effectiveStatus, "ok");
  assert.equal(normalized.quotas[0].snapshotId, "snap-5h");
  assert.equal(normalized.claimable, true);
});

test("a v2 document can never declare itself executable", () => {
  for (const executable of [true, "false", 0, null]) {
    const r = check(doc({ executable }));
    assert.deepEqual(r.issues, ["executable_claim_rejected"]);
    assert.equal(r.valid, false);
    assert.equal(r.executable, false);
    assert.deepEqual(r.claimable, []);
    assert.equal(r.normalized, null);
  }
  // No implicit default either: the field must say false out loud.
  const missing = check(omit(doc(), "executable"));
  assert.deepEqual(missing.issues, ["executable_missing"]);
  assert.equal(missing.valid, false);
  assert.equal(missing.executable, false);
});

test("execution may only name the v1 approval/claim path", () => {
  for (const claimPath of ["v2_direct", "direct", "v1", 1, null]) {
    const r = check(doc({ claimPath }));
    assert.deepEqual(r.issues, ["claim_path_invalid"]);
    assert.equal(r.valid, false);
    assert.equal(r.normalized, null);
  }
  const missing = check(omit(doc(), "claimPath"));
  assert.deepEqual(missing.issues, ["claim_path_missing"]);
});

test("a self-declared approval reference is rejected", () => {
  const r = check(doc({ approvalRef: "approval-1" }));
  assert.deepEqual(r.issues, ["approval_self_declared"]);
  assert.equal(r.valid, false);
  // An explicit null is how a candidate says "not approved yet".
  const explicitNull = check(doc({ approvalRef: null }));
  assert.deepEqual(explicitNull.issues, []);
  assert.equal(explicitNull.valid, true);
});

test("the schema version is exact and v1 is not accepted here", () => {
  for (const schemaVersion of ["0.1", "2", "2.1", 2]) {
    const r = check(doc({ schemaVersion }));
    assert.deepEqual(r.issues, ["schema_version_invalid"]);
    assert.equal(r.valid, false);
  }
  assert.deepEqual(check(omit(doc(), "schemaVersion")).issues, ["schema_version_missing"]);
});

test("an unknown document field fails closed instead of being ignored", () => {
  const r = check(doc({ executableOverride: true, authorized: true }));
  assert.deepEqual(r.issues, [
    "unknown_field:document.executableOverride",
    "unknown_field:document.authorized",
  ]);
  assert.equal(r.valid, false);
  assert.deepEqual(r.claimable, []);
});

test("a work key, revision, generation and mode are explicit and validated", () => {
  assert.deepEqual(check(doc({ workKey: "Office:Task Pool" })).issues, ["work_key_invalid"]);
  assert.deepEqual(check(omit(doc(), "workKey")).issues, ["work_key_missing"]);
  for (const revision of [0, -1, 1.5, Number.NaN, "1"]) {
    assert.deepEqual(check(doc({ revision })).issues, ["revision_invalid"]);
  }
  for (const generation of [0, -1, 2.5, Number.POSITIVE_INFINITY]) {
    assert.deepEqual(check(doc({ generation })).issues, ["generation_invalid"]);
  }
  for (const assignmentMode of ["anybody", "ASSIGNED", null]) {
    assert.deepEqual(check(doc({ assignmentMode })).issues, ["assignment_mode_invalid"]);
  }
});

test("a policy claim cap must be a positive integer, never rounded or uncapped", () => {
  for (const cap of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "2", true]) {
    const r = check(doc({ policyMaxConcurrentClaims: cap }));
    assert.deepEqual(r.issues, ["policy_max_concurrent_claims_invalid"], String(cap));
    assert.equal(r.valid, false);
    assert.deepEqual(r.claimable, []);
  }
  assert.deepEqual(check(omit(doc(), "policyMaxConcurrentClaims")).issues, [
    "policy_max_concurrent_claims_invalid",
  ]);
});

test("the effective cap is min(policy ceiling, candidate cap)", () => {
  assert.equal(effectiveMaxConcurrentClaims(4, 2), 2);
  assert.equal(effectiveMaxConcurrentClaims(4, 10), 4);
  assert.equal(effectiveMaxConcurrentClaims(4, null), 4);
  assert.equal(effectiveMaxConcurrentClaims(4), 4);
  // Invalid inputs are unknown, never a guess.
  for (const [policy, candidate] of [[0, 2], [4, 1.5], [4, 0], [4, -1], [Number.NaN, 2], [4, Number.NaN]]) {
    assert.equal(effectiveMaxConcurrentClaims(policy, candidate), null, `${policy}/${candidate}`);
  }

  const lower = check(doc({ candidates: [entry("a", { maxConcurrentClaims: 1 })] }));
  assert.equal(lower.candidates[0].effectiveMaxConcurrentClaims, 1);
  assert.equal(lower.normalized.candidates[0].effectiveMaxConcurrentClaims, 1);

  // A candidate cap can only lower the policy ceiling, never raise it.
  const higher = check(doc({ candidates: [entry("a", { maxConcurrentClaims: 99 })] }));
  assert.equal(higher.candidates[0].effectiveMaxConcurrentClaims, 2);
  assert.equal(higher.normalized.candidates[0].maxConcurrentClaims, 99);
});

test("candidate caps and counters are integers; anything else is a defect", () => {
  for (const cap of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "2"]) {
    const r = check(doc({ candidates: [entry("a", { maxConcurrentClaims: cap })] }));
    assert.equal(r.valid, false, String(cap));
    assert.deepEqual(decisionFor(r, "a").issues, ["max_concurrent_claims_invalid"]);
    assert.equal(r.normalized, null);
  }
  const missingCap = check(doc({ candidates: [omit(entry("a"), "maxConcurrentClaims")] }));
  assert.deepEqual(decisionFor(missingCap, "a").issues, ["max_concurrent_claims_missing"]);

  assert.deepEqual(
    decisionFor(check(doc({ candidates: [omit(entry("a"), "activeClaims")] })), "a").issues,
    ["active_claims_missing"],
  );
  for (const active of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "0"]) {
    assert.deepEqual(
      decisionFor(check(doc({ candidates: [entry("a", { activeClaims: active })] })), "a").issues,
      ["active_claims_invalid"],
      String(active),
    );
  }
});

test("authority is explicit: a missing authorized is a defect, not false", () => {
  assert.deepEqual(
    decisionFor(check(doc({ candidates: [omit(entry("a"), "authorized")] })), "a").issues,
    ["authorized_missing"],
  );
  assert.deepEqual(
    decisionFor(check(doc({ candidates: [entry("a", { authorized: "yes" })] })), "a").issues,
    ["authorized_invalid"],
  );
  // An explicit false is representable, well formed and not claimable.
  const refused = check(doc({ candidates: [entry("a", { authorized: false })] }));
  assert.equal(refused.valid, true);
  assert.deepEqual(decisionFor(refused, "a").reasons, ["not_authorized"]);
  assert.deepEqual(refused.claimable, []);
});

test("an unknown candidate field fails closed", () => {
  const r = check(doc({ candidates: [entry("a", { authorizedBy: "assistant-01" })] }));
  assert.deepEqual(decisionFor(r, "a").issues, ["unknown_field:candidate.authorizedBy"]);
  assert.equal(r.valid, false);
});

test("a participant appears once and ids are validated", () => {
  const duplicated = check(doc({ candidates: [entry("a"), entry("a")] }));
  assert.equal(duplicated.valid, false);
  assert.deepEqual(duplicated.candidates[0].issues, []);
  assert.deepEqual(duplicated.candidates[1].issues, ["duplicate_candidate:a"]);
  assert.deepEqual(
    decisionFor(check(doc({ candidates: [entry("bad id")] })), "bad id").issues,
    ["participant_id_invalid"],
  );
  assert.deepEqual(
    decisionFor(check(doc({ candidates: [omit(entry("a"), "participantId")] })), null).issues,
    ["participant_id_missing"],
  );
});

test("the executor is an alias identity only, never a secret or an email", () => {
  const secret = check(doc({ candidates: [entry("a", {
    actualExecutor: { ...entry("a").actualExecutor, accountAlias: "sk-live-abcdef123456" },
  })] }));
  assert.deepEqual(decisionFor(secret, "a").issues, ["executor_alias_secret_shaped"]);

  const email = check(doc({ candidates: [entry("a", {
    actualExecutor: { ...entry("a").actualExecutor, accountAlias: "jay@example.com" },
  })] }));
  assert.deepEqual(decisionFor(email, "a").issues, ["executor_alias_invalid"]);

  const withCredentials = check(doc({ candidates: [entry("a", {
    actualExecutor: { ...entry("a").actualExecutor, token: "abc" },
  })] }));
  assert.deepEqual(decisionFor(withCredentials, "a").issues, ["unknown_field:executor.token"]);

  assert.deepEqual(
    decisionFor(check(doc({ candidates: [entry("a", { actualExecutor: undefined })] })), "a").issues,
    ["executor_missing"],
  );
  assert.deepEqual(
    decisionFor(check(doc({ candidates: [entry("a", {
      actualExecutor: { ...entry("a").actualExecutor, model: " " },
    })] })), "a").issues,
    ["executor_model_invalid"],
  );
});

test("every executor and quota identifier refuses a secret-shaped value", () => {
  const altered = (executor, quota) => check(doc({ candidates: [entry("a", {
    ...(executor ? { actualExecutor: { ...entry("a").actualExecutor, ...executor } } : {}),
    ...(quota ? { quotas: [snap("5h", quota)] } : {}),
  })] }));

  // #340: the rule covers provider, model, quota group and snapshot id,
  // not only the account alias, so no credential prefix enters the record.
  assert.deepEqual(
    decisionFor(altered({ provider: "sk-live-abcdef123456" }), "a").issues,
    ["executor_provider_secret_shaped"],
  );
  assert.deepEqual(
    decisionFor(altered({ model: "ghp_abcdefghijklmnop" }), "a").issues,
    ["executor_model_secret_shaped"],
  );
  assert.deepEqual(
    decisionFor(altered({ quotaGroupId: "github_pat_11ABCDEFG" }), "a").issues,
    ["executor_quota_group_secret_shaped"],
  );
  assert.deepEqual(
    decisionFor(altered({}, { snapshotId: "xoxb-123456789012" }), "a").issues,
    ["quota_snapshot_secret_shaped"],
  );
  assert.deepEqual(
    decisionFor(altered({}, { quotaGroupId: "Bearer-abcdef-123456" }), "a").issues,
    ["quota_group_secret_shaped"],
  );
  // A secret-shaped value is a defect on its own, never a valid document.
  const r = check(doc({ candidates: [entry("a", {
    actualExecutor: { ...entry("a").actualExecutor, provider: "sk-live-abcdef123456" },
  })] }));
  assert.equal(r.valid, false);
  assert.equal(r.normalized, null);
  assert.deepEqual(r.claimable, []);
});

test("a quota snapshot is explicit, auditable and belongs to the executor group", () => {
  const altered = (quota, executor) => check(doc({ candidates: [entry("a", {
    ...(executor ? { actualExecutor: { ...entry("a").actualExecutor, ...executor } } : {}),
    quotas: [snap("5h", quota)],
  })] }));

  assert.deepEqual(decisionFor(altered({ window: "24h" }), "a").issues, ["quota_window_invalid"]);
  assert.deepEqual(decisionFor(altered({ status: "plenty" }), "a").issues, [
    "quota_status_invalid",
    "quota_remaining_fraction_unexpected",
  ]);
  assert.deepEqual(decisionFor(altered({ source: "guess" }), "a").issues, ["quota_source_invalid"]);
  assert.deepEqual(decisionFor(altered({ observedAt: "yesterday" }), "a").issues, [
    "quota_observed_at_invalid",
  ]);
  assert.deepEqual(decisionFor(altered({ snapshotId: "" }), "a").issues, ["quota_snapshot_invalid"]);
  assert.deepEqual(decisionFor(altered({ token: "abc" }), "a").issues, ["unknown_field:quota.token"]);
  // The executor and the snapshot must name the same group: no double count.
  assert.deepEqual(
    decisionFor(altered({}, { quotaGroupId: "other-group" }), "a").issues,
    ["quota_group_mismatch"],
  );
});

test("the quotas field is a list of snapshots, one per required window", () => {
  for (const quotas of [[], "5h", {}, 1, true]) {
    assert.deepEqual(
      decisionFor(check(doc({ candidates: [entry("a", { quotas })] })), "a").issues,
      ["quotas_invalid"],
      String(quotas),
    );
  }
  assert.deepEqual(
    decisionFor(check(doc({ candidates: [omit(entry("a"), "quotas")] })), "a").issues,
    ["quotas_missing"],
  );
  // A snapshot entry that is not an object is a defect on its own.
  assert.deepEqual(
    decisionFor(check(doc({ candidates: [entry("a", { quotas: [null] })] })), "a").issues,
    ["quota_entry_missing"],
  );
  assert.deepEqual(
    decisionFor(check(doc({ candidates: [entry("a", { quotas: ["5h"] })] })), "a").issues,
    ["quota_entry_invalid"],
  );
  // A document that still sends the old single `quota` object fails closed
  // instead of being read as one window: that is the bypass shape.
  const single = omit({ ...entry("a"), quota: snap("5h") }, "quotas");
  assert.deepEqual(decisionFor(check(doc({ candidates: [single] })), "a").issues, [
    "unknown_field:candidate.quota",
    "quotas_missing",
  ]);
});

test("the required window set comes only from the server policy", () => {
  // Missing policy: fail closed, never "no required windows = no limit".
  const missing = validateManifestV2(doc());
  assert.deepEqual(missing.issues, ["quota_policy_missing"]);
  assert.equal(missing.valid, false);
  assert.equal(missing.normalized, null);
  assert.deepEqual(missing.claimable, []);

  // A policy that cannot say which windows bind is a defect, not a default.
  for (const quotaPolicy of [null, "providers", [], { providers: [] }, { providers: "agent-b" },
                             { providers: { AgentB: ["5h"] } }, { requiredWindows: { "agent-b": ["5h"] } }]) {
    const r = check(doc(), { quotaPolicy });
    assert.ok(r.issues.length > 0, JSON.stringify(quotaPolicy));
    assert.equal(r.valid, false, JSON.stringify(quotaPolicy));
    assert.equal(r.normalized, null, JSON.stringify(quotaPolicy));
  }
  // An empty required set is exactly the "no limit" reading that must fail.
  assert.deepEqual(check(doc(), { quotaPolicy: { providers: { "agent-b": [] } } }).issues, [
    "quota_policy_required_windows_empty:agent-b",
  ]);
  // An unknown or repeated window in the policy is a server defect too.
  assert.deepEqual(check(doc(), { quotaPolicy: { providers: { "agent-b": ["5h", "24h"] } } }).issues, [
    "quota_policy_window_invalid:agent-b",
  ]);
  assert.deepEqual(check(doc(), { quotaPolicy: { providers: { "agent-b": ["5h", "5h"] } } }).issues, [
    "quota_policy_window_duplicate:agent-b",
  ]);

  // A provider the policy does not cover cannot claim: its binding windows
  // are unknown, so no observation could satisfy them.
  const uncovered = check(doc(), { quotaPolicy: { providers: { anthropic: ["5h"] } } });
  assert.equal(uncovered.valid, false);
  assert.deepEqual(decisionFor(uncovered, "agent-b-02").issues, [
    "quota_policy_provider_unsupported:agent-b",
  ]);
  assert.deepEqual(uncovered.claimable, []);

  // Extra providers in the server map are harmless; only the used one
  // matters.
  const wide = check(doc(), {
    quotaPolicy: { providers: { anthropic: ["5h", "weekly"], "agent-b": ["5h"] } },
  });
  assert.deepEqual(wide.issues, []);
  assert.equal(wide.valid, true);

  // A document cannot declare, shrink or extend the required windows.
  assert.deepEqual(check(doc({ requiredWindows: ["5h"] })).issues, [
    "unknown_field:document.requiredWindows",
  ]);
  assert.deepEqual(
    decisionFor(check(doc({ candidates: [entry("a", { requiredWindows: ["5h"] })] })), "a").issues,
    ["unknown_field:candidate.requiredWindows"],
  );
});

test("a candidate must carry every required window, once, and no other", () => {
  const policy = POLICY_5H_WEEKLY;

  // One of two windows is the single-window bypass, not a smaller claim.
  const bypass = check(doc({ candidates: [entry("a")] }), { quotaPolicy: policy });
  assert.equal(bypass.valid, false);
  assert.deepEqual(decisionFor(bypass, "a").issues, [
    "quota_single_window_bypass:5h",
    "quota_window_missing:weekly",
  ]);
  assert.deepEqual(bypass.claimable, []);
  assert.equal(bypass.normalized, null);

  // Submitting only the other window is the same bypass, named honestly.
  const other = check(doc({ candidates: [entry("a", { quotas: [snap("weekly")] })] }), {
    quotaPolicy: policy,
  });
  assert.deepEqual(decisionFor(other, "a").issues, [
    "quota_single_window_bypass:weekly",
    "quota_window_missing:5h",
  ]);

  // A duplicate window would let one limit be reported twice.
  const duplicate = check(doc({ candidates: [entry("a", {
    quotas: [snap("5h"), snap("5h", { snapshotId: "snap-5h-again" }), snap("weekly")],
  })] }), { quotaPolicy: policy });
  assert.deepEqual(decisionFor(duplicate, "a").issues, ["quota_window_duplicate:5h"]);

  // A window the policy does not require is a defect, never extra headroom.
  const extra = check(doc({ candidates: [entry("a", {
    quotas: [snap("5h"), snap("daily")],
  })] }), { quotaPolicy: policy });
  assert.deepEqual(decisionFor(extra, "a").issues, [
    "quota_window_missing:weekly",
    "quota_window_not_required:daily",
  ]);

  // ...and the same for a wider submission under a one-window policy.
  const wider = check(doc({ candidates: [entry("a", { quotas: bothWindows() })] }));
  assert.deepEqual(decisionFor(wider, "a").issues, ["quota_window_not_required:weekly"]);
});

test("every required window must be ok at once, and each reports its own reason", () => {
  const policy = POLICY_5H_WEEKLY;

  const both = check(doc({ candidates: [entry("a", { quotas: bothWindows() })] }), {
    quotaPolicy: policy,
  });
  assert.deepEqual(both.issues, []);
  assert.equal(both.valid, true);
  assert.deepEqual(both.claimable, ["a"]);
  assert.deepEqual(decisionFor(both, "a").requiredWindows, ["5h", "weekly"]);
  assert.deepEqual(decisionFor(both, "a").quotaWindows.map(w => w.window), ["5h", "weekly"]);
  assert.ok(decisionFor(both, "a").quotaWindows.every(w => w.blockReason === null));
  assert.equal(both.normalized.candidates[0].quotas.length, 2);

  // A healthy 5h window cannot carry an exhausted weekly one: AND, per
  // window, with the binding window named.
  const weeklyOut = check(doc({ candidates: [entry("a", {
    quotas: bothWindows({}, {
      status: "exhausted", remainingFraction: 0, resetAt: "2026-12-16T00:00:00Z",
    }),
  })] }), { quotaPolicy: policy });
  assert.equal(weeklyOut.valid, true);
  assert.deepEqual(decisionFor(weeklyOut, "a").reasons, ["quota_exhausted:weekly"]);
  assert.deepEqual(weeklyOut.claimable, []);
  assert.equal(decisionFor(weeklyOut, "a").quotaWindows[0].blockReason, null);
  assert.equal(decisionFor(weeklyOut, "a").quotaWindows[1].blockReason, "quota_exhausted:weekly");

  // Two blocking windows report two reasons, in policy order.
  const bothOut = check(doc({ candidates: [entry("a", {
    quotas: [
      snap("5h", { remainingFraction: 0, resetAt: "2026-12-14T12:00:00Z" }),
      snap("weekly", { status: "exhausted", remainingFraction: 0, resetAt: "2026-12-16T00:00:00Z" }),
    ],
  })] }), { quotaPolicy: policy });
  assert.deepEqual(decisionFor(bothOut, "a").reasons, [
    "quota_exhausted:5h",
    "quota_exhausted:weekly",
  ]);

  // Unknown, unsupported and stale block an autonomous claim per window.
  for (const status of ["unknown", "unsupported", "stale"]) {
    const r = check(doc({ candidates: [entry("a", {
      quotas: [snap("5h"), snap("weekly", { status, remainingFraction: undefined })],
    })] }), { quotaPolicy: policy });
    assert.equal(r.valid, true, status);
    assert.deepEqual(decisionFor(r, "a").reasons, ["quota_" + status + ":weekly"], status);
    assert.deepEqual(r.claimable, [], status);
  }

  // A low but positive remainder on every window is still a claim.
  const low = check(doc({ candidates: [entry("a", {
    quotas: bothWindows({ remainingFraction: 0.01 }, { remainingFraction: 0.02 }),
  })] }), { quotaPolicy: policy });
  assert.deepEqual(decisionFor(low, "a").reasons, []);
  assert.deepEqual(low.claimable, ["a"]);
});

test("a passed reset does not promote an exhausted window; a new snapshot does", () => {
  const policy = POLICY_5H_WEEKLY;
  const withWeekly = weekOver => doc({ candidates: [entry("a", {
    quotas: [snap("5h"), snap("weekly", weekOver)],
  })] });

  // Before the reset the block is plain exhaustion.
  const before = check(withWeekly({
    status: "exhausted", remainingFraction: 0, resetAt: "2026-12-15T00:00:00Z",
  }), { quotaPolicy: policy, now: "2026-12-14T23:00:00Z" });
  assert.deepEqual(decisionFor(before, "a").reasons, ["quota_exhausted:weekly"]);
  assert.equal(decisionFor(before, "a").quotaWindows[1].requiresNewSnapshot, false);

  // At and after `resetAt` the same snapshot is still not `ok`: time never
  // promotes it, it only asks for a new observation.
  for (const now of ["2026-12-15T00:00:00Z", "2026-12-15T09:00:00Z"]) {
    const after = check(withWeekly({
      status: "exhausted", remainingFraction: 0, resetAt: "2026-12-15T00:00:00Z",
    }), { quotaPolicy: policy, now });
    assert.deepEqual(decisionFor(after, "a").reasons, [
      "quota_exhausted:weekly",
      "quota_reset_requires_new_snapshot:weekly",
    ], now);
    assert.deepEqual(after.claimable, [], now);
    assert.equal(decisionFor(after, "a").quotaWindows[1].requiresNewSnapshot, true, now);
    assert.equal(after.normalized.candidates[0].quotas[1].effectiveStatus, "exhausted", now);
  }

  // A fresh observation after the reset is what makes it claimable again.
  const refreshed = check(withWeekly({
    observedAt: "2026-12-15T00:05:00Z", remainingFraction: 0.4,
  }), { quotaPolicy: policy, now: "2026-12-15T00:10:00Z" });
  assert.deepEqual(decisionFor(refreshed, "a").reasons, []);
  assert.deepEqual(refreshed.claimable, ["a"]);

  // `now` is caller input and must name a real instant.
  for (const now of ["soon", "2026-02-30T00:00:00Z", 0, null]) {
    assert.deepEqual(check(doc(), { now }).issues, ["now_invalid"], String(now));
  }
});

test("the assisted path still needs an operator decision for an unknown window", () => {
  const policy = POLICY_5H_WEEKLY;
  const stale = doc({ candidates: [entry("a", {
    quotas: [snap("5h"), snap("weekly", { status: "stale", remainingFraction: undefined })],
  })] });

  const autonomous = check(stale, { quotaPolicy: policy });
  assert.deepEqual(decisionFor(autonomous, "a").reasons, ["quota_stale:weekly"]);
  assert.equal(decisionFor(autonomous, "a").requiresOperatorDecision, false);

  const assisted = check(stale, { quotaPolicy: policy, allowQuotaUnknown: true });
  assert.deepEqual(decisionFor(assisted, "a").reasons, []);
  assert.equal(decisionFor(assisted, "a").claimable, true);
  assert.equal(decisionFor(assisted, "a").requiresOperatorDecision, true);
  assert.equal(decisionFor(assisted, "a").quotaWindows[1].requiresOperatorDecision, true);

  // The flag never opens an exhausted window: only a reset and a new
  // snapshot can.
  const exhausted = check(doc({ candidates: [entry("a", {
    quotas: [snap("5h"), snap("weekly", {
      status: "exhausted", remainingFraction: 0, resetAt: "2026-12-16T00:00:00Z",
    })],
  })] }), { quotaPolicy: policy, allowQuotaUnknown: true });
  assert.deepEqual(decisionFor(exhausted, "a").reasons, ["quota_exhausted:weekly"]);
  assert.equal(decisionFor(exhausted, "a").requiresOperatorDecision, false);
});

test("a timestamp must name a real calendar instant", () => {
  const altered = quota => check(doc({ candidates: [entry("a", { quotas: [snap("5h", quota)] })] }));

  // #340: a rolled-over date is not a date the snapshot could have been
  // observed at; a Date parser would silently read 2026-02-30 as March.
  for (const observedAt of [
    "2026-02-30T00:00:00Z",
    "2026-02-29T00:00:00Z",
    "2026-04-31T00:00:00Z",
    "2026-13-01T00:00:00Z",
    "2026-00-10T00:00:00Z",
    "2026-12-14T24:00:00Z",
    "2026-12-14T07:60:00Z",
    "2026-12-14T07:00:00+24:00",
    "2026-12-14T07:00:00+09:60",
  ]) {
    assert.deepEqual(
      decisionFor(altered({ observedAt }), "a").issues,
      ["quota_observed_at_invalid"],
      observedAt,
    );
  }
  // A rolled-over reset time is a defect too, and cannot hide the
  // missing reset a hard block needs.
  assert.deepEqual(
    decisionFor(altered({
      status: "exhausted", remainingFraction: 0, resetAt: "2026-02-30T00:00:00Z",
    }), "a").issues,
    ["quota_reset_at_invalid", "quota_reset_missing"],
  );
  // A real leap day, a stated offset and fractional seconds stay valid.
  for (const observedAt of [
    "2028-02-29T00:00:00Z",
    "2026-12-14T16:00:00+09:00",
    "2026-12-14T07:00:00.123456789Z",
  ]) {
    const r = check(doc({ candidates: [entry("a", { quotas: [snap("5h", { observedAt })] })] }));
    assert.deepEqual(r.issues, [], observedAt);
    assert.equal(r.valid, true, observedAt);
  }
});

test("a quota fraction is required for ok/exhausted and forbidden elsewhere", () => {
  const altered = quota => check(doc({ candidates: [entry("a", { quotas: [snap("5h", quota)] })] }));
  for (const fraction of [undefined, -0.1, 1.1, Number.NaN, "0.5", null]) {
    assert.deepEqual(
      decisionFor(altered({ remainingFraction: fraction }), "a").issues,
      ["quota_remaining_fraction_invalid"],
      String(fraction),
    );
  }
  assert.deepEqual(
    decisionFor(altered({ status: "exhausted", remainingFraction: 0.2, resetAt: "2026-12-14T09:00:00Z" }), "a").issues,
    ["quota_remaining_fraction_invalid"],
  );
  // Under unknown/unsupported/stale a fraction would be a guess.
  for (const status of ["unknown", "unsupported", "stale"]) {
    assert.deepEqual(
      decisionFor(altered({ status, remainingFraction: 0.5 }), "a").issues,
      ["quota_remaining_fraction_unexpected"],
      status,
    );
  }
});

test("a zero or exhausted quota is a hard block with a reset time", () => {
  const zero = check(doc({ candidates: [entry("a", {
    quotas: [snap("5h", { remainingFraction: 0, resetAt: "2026-12-14T09:00:00Z" })],
  })] }));
  assert.equal(zero.valid, true);
  assert.equal(zero.normalized.candidates[0].quotas[0].effectiveStatus, "exhausted");
  assert.equal(zero.normalized.candidates[0].quotas[0].resetAt, "2026-12-14T09:00:00Z");
  assert.deepEqual(decisionFor(zero, "a").reasons, ["quota_exhausted:5h"]);
  assert.deepEqual(zero.claimable, []);

  const exhausted = check(doc({ candidates: [entry("a", {
    quotas: [snap("5h", { status: "exhausted", remainingFraction: 0, resetAt: "2026-12-14T09:00:00Z" })],
  })] }));
  assert.deepEqual(decisionFor(exhausted, "a").reasons, ["quota_exhausted:5h"]);
  assert.equal(exhausted.normalized.candidates[0].quotas[0].resetAt, "2026-12-14T09:00:00Z");

  // A hard block without a reset time cannot be re-evaluated: a defect.
  for (const quota of [
    { status: "exhausted", remainingFraction: 0 },
    // A fresh zero is exhausted even when the snapshot still says `ok`.
    { status: "ok", remainingFraction: 0 },
  ]) {
    const noReset = check(doc({ candidates: [entry("a", { quotas: [snap("5h", quota)] })] }));
    assert.equal(noReset.valid, false);
    assert.deepEqual(decisionFor(noReset, "a").issues, ["quota_reset_missing"]);
  }
});

test("a low but positive quota is not a hard block", () => {
  const r = check(doc({ candidates: [entry("a", { quotas: [snap("5h", { remainingFraction: 0.01 })] })] }));
  assert.deepEqual(decisionFor(r, "a").reasons, []);
  assert.equal(decisionFor(r, "a").claimable, true);
});

test("only a running claim is claimable; interruption states never auto-resume", () => {
  for (const claimState of ["interrupted_quota", "interrupted_unknown", "superseded"]) {
    const r = check(doc({ candidates: [entry("a", { claimState, autoResume: false })] }));
    assert.equal(r.valid, true, claimState);
    assert.deepEqual(decisionFor(r, "a").reasons, ["claim_state_" + claimState]);
    assert.deepEqual(r.claimable, []);

    const missing = check(doc({ candidates: [omit(entry("a", { claimState }), "autoResume")] }));
    assert.equal(missing.valid, false, claimState);
    assert.deepEqual(decisionFor(missing, "a").issues, ["auto_resume_missing"]);

    const auto = check(doc({ candidates: [entry("a", { claimState, autoResume: true })] }));
    assert.equal(auto.valid, false, claimState);
    assert.deepEqual(decisionFor(auto, "a").issues, ["auto_resume_not_allowed"]);
  }
  for (const claimState of ["completed", "failed"]) {
    const r = check(doc({ candidates: [entry("a", { claimState })] }));
    assert.deepEqual(decisionFor(r, "a").reasons, ["claim_state_" + claimState]);
  }
  const unknown = check(doc({ candidates: [entry("a", { claimState: "paused" })] }));
  assert.deepEqual(decisionFor(unknown, "a").issues, ["claim_state_invalid"]);
  // autoResume true is refused even on a running entry.
  assert.deepEqual(
    decisionFor(check(doc({ candidates: [entry("a", { autoResume: true })] })), "a").issues,
    ["auto_resume_not_allowed"],
  );
});

test("the concurrent claim cap rejects at the cap and reports the remainder", () => {
  const atCap = check(doc({ candidates: [entry("a", { activeClaims: 2 })] }));
  assert.deepEqual(decisionFor(atCap, "a").reasons, ["active_claims_at_cap"]);
  assert.equal(decisionFor(atCap, "a").remainingClaims, 0);
  const overCap = check(doc({ candidates: [entry("a", { activeClaims: 3 })] }));
  assert.deepEqual(decisionFor(overCap, "a").reasons, ["active_claims_at_cap"]);
  assert.equal(decisionFor(overCap, "a").remainingClaims, -1);
  const free = check(doc({ candidates: [entry("a", { activeClaims: 1 })] }));
  assert.deepEqual(decisionFor(free, "a").reasons, []);
  assert.equal(decisionFor(free, "a").remainingClaims, 1);
});

test("fencing accepts only the current generation", () => {
  assert.equal(check(doc(), { currentGeneration: 3 }).valid, true);
  const stale = check(doc(), { currentGeneration: 4 });
  assert.deepEqual(stale.issues, ["generation_not_current"]);
  assert.equal(stale.valid, false);
  assert.equal(stale.normalized, null);
  for (const currentGeneration of [0, 1.5, Number.NaN, "3"]) {
    assert.deepEqual(check(doc(), { currentGeneration }).issues, ["current_generation_invalid"]);
  }
});

test("a non-object document or missing candidates admits nobody", () => {
  for (const input of [null, undefined, [], "manifest", 42, true]) {
    const r = check(input);
    assert.deepEqual(r.issues, ["document_not_object"], String(input));
    assert.equal(r.valid, false);
    assert.equal(r.executable, false);
    assert.deepEqual(r.claimable, []);
  }
  for (const candidates of [undefined, null, [], "agent-b-02", {}]) {
    const r = check(doc({ candidates }));
    assert.deepEqual(r.issues, ["candidates_missing"], String(candidates));
    assert.equal(r.valid, false);
  }
});

test("several defects are reported in evaluation order", () => {
  const r = check(doc({
    schemaVersion: "0.1",
    generation: 1.5,
    assignmentMode: "anybody",
    executable: true,
    claimPath: "v2",
    approvalRef: "approval-1",
    policyMaxConcurrentClaims: 2.5,
  }), { currentGeneration: 0 });
  assert.deepEqual(r.issues, [
    "current_generation_invalid",
    "schema_version_invalid",
    "generation_invalid",
    "assignment_mode_invalid",
    "executable_claim_rejected",
    "claim_path_invalid",
    "approval_self_declared",
    "policy_max_concurrent_claims_invalid",
  ]);
});

test("claimable ids keep input order and one bad entry invalidates the document", () => {
  // Each participant brings its own account group and snapshot, so the
  // shared-snapshot consistency rule below never confuses one
  // participant's headroom with another's.
  const r = check(doc({ policyMaxConcurrentClaims: 2, candidates: [
    inGroup("bbb", "bbb-free"),
    inGroup("aaa", "aaa-free", ["5h"], { "5h": { remainingFraction: 0.7 } }, { activeClaims: 2 }),
    inGroup("ccc", "ccc-free", ["5h"], {
      "5h": { remainingFraction: 0, resetAt: "2026-12-14T09:00:00Z" },
    }),
    inGroup("ddd", "ddd-free"),
  ] }));
  assert.equal(r.valid, true);
  assert.deepEqual(r.claimable, ["bbb", "ddd"]);
  assert.deepEqual(r.candidates.map(d => d.participantId), ["bbb", "aaa", "ccc", "ddd"]);
  assert.deepEqual(decisionFor(r, "aaa").reasons, ["active_claims_at_cap"]);
  assert.deepEqual(decisionFor(r, "ccc").reasons, ["quota_exhausted:5h"]);

  // One malformed entry takes the whole candidate down (fail closed).
  const broken = check(doc({ candidates: [entry("bbb"), entry("aaa", { authorized: undefined })] }));
  assert.equal(broken.valid, false);
  assert.deepEqual(broken.claimable, []);
  assert.equal(broken.normalized, null);
});

// #340 blocking (a): a document with any defect admits nobody, and no
// sibling verdict may still say it could claim.
test("a defective entry makes every well-formed sibling not claimable", () => {
  const r = check(doc({ candidates: [
    entry("aaa"),
    entry("bbb", { authorized: "yes" }),
  ] }));
  assert.equal(r.valid, false);
  assert.deepEqual(r.claimable, []);
  assert.equal(r.normalized, null);
  assert.equal(r.candidates.length, 2);
  assert.ok(r.candidates.every(c => c.claimable === false));
  // The untouched sibling says why it cannot claim now.
  assert.deepEqual(decisionFor(r, "aaa").reasons, ["document_invalid"]);
  assert.deepEqual(decisionFor(r, "bbb").issues, ["authorized_invalid"]);
  assert.deepEqual(decisionFor(r, "bbb").reasons, []);

  // A sibling already blocked for its own reason keeps that reason and is
  // not rewritten: `document_invalid` only explains a verdict that would
  // otherwise have been `claimable: true`.
  const alreadyBlocked = check(doc({ candidates: [
    entry("aaa", { activeClaims: 2 }),
    entry("bbb", { authorized: 1 }),
  ] }));
  assert.equal(alreadyBlocked.valid, false);
  assert.deepEqual(decisionFor(alreadyBlocked, "aaa").reasons, ["active_claims_at_cap"]);
  assert.equal(decisionFor(alreadyBlocked, "aaa").claimable, false);

  // The same holds for a window-set defect: a sibling that submits one
  // window under a two-window policy admits nobody.
  const bypassed = check(doc({ candidates: [
    entry("aaa", { quotas: bothWindows() }),
    entry("bbb"),
  ] }), { quotaPolicy: POLICY_5H_WEEKLY });
  assert.equal(bypassed.valid, false);
  assert.deepEqual(bypassed.claimable, []);
  assert.deepEqual(decisionFor(bypassed, "aaa").reasons, ["document_invalid"]);
  assert.deepEqual(decisionFor(bypassed, "bbb").issues, [
    "quota_single_window_bypass:5h",
    "quota_window_missing:weekly",
  ]);
});

// #340 blocking (b): one quota group and window describe one snapshot, so
// two entries cannot disagree about the same capacity.
test("entries sharing a quota group and window must agree on the snapshot", () => {
  const policy = POLICY_5H_WEEKLY;
  const share = (participantId, perWindow = {}) =>
    inGroup(participantId, "shared-group", ["5h", "weekly"], perWindow);

  const consistent = check(doc({ candidates: [share("aaa"), share("bbb")] }), {
    quotaPolicy: policy,
  });
  assert.deepEqual(consistent.issues, []);
  assert.equal(consistent.valid, true);
  assert.deepEqual(consistent.claimable, ["aaa", "bbb"]);

  // `ok 0.7` for one and `exhausted` for the other is the same account
  // reported twice with two answers: a document defect, not a ranking.
  const mismatch = check(doc({ candidates: [
    share("aaa"),
    share("bbb", {
      weekly: { status: "exhausted", remainingFraction: 0, resetAt: "2026-12-16T00:00:00Z" },
    }),
  ] }), { quotaPolicy: policy });
  assert.deepEqual(mismatch.issues, ["quota_group_snapshot_mismatch"]);
  assert.equal(mismatch.valid, false);
  assert.equal(mismatch.normalized, null);
  assert.deepEqual(mismatch.claimable, []);
  assert.ok(mismatch.candidates.every(c => c.claimable === false));
  assert.deepEqual(decisionFor(mismatch, "aaa").reasons, ["document_invalid"]);
  assert.deepEqual(decisionFor(mismatch, "bbb").reasons, ["quota_exhausted:weekly"]);

  // A different snapshot id for one window inside one group is also a
  // disagreement, and so is a different observation time or source.
  for (const perWindow of [
    { weekly: { snapshotId: "snap-other" } },
    { "5h": { observedAt: "2026-12-14T07:05:00Z" } },
    { weekly: { source: "user_capture" } },
  ]) {
    const r = check(doc({ candidates: [share("aaa"), share("bbb", perWindow)] }), {
      quotaPolicy: policy,
    });
    assert.deepEqual(r.issues, ["quota_group_snapshot_mismatch"], JSON.stringify(perWindow));
    assert.equal(r.valid, false, JSON.stringify(perWindow));
  }

  // Two different groups may report different numbers: nothing is shared.
  const twoGroups = check(doc({ candidates: [
    inGroup("aaa", "group-a", ["5h", "weekly"]),
    inGroup("bbb", "group-b", ["5h", "weekly"], {
      weekly: { remainingFraction: 0.1 },
    }),
  ] }), { quotaPolicy: policy });
  assert.deepEqual(twoGroups.issues, []);
  assert.equal(twoGroups.valid, true);
  assert.deepEqual(twoGroups.claimable, ["aaa", "bbb"]);
});

test("one snapshot id must describe exactly one snapshot", () => {
  const policy = POLICY_5H_WEEKLY;

  // The same id reused for two windows of one account: one id, two
  // snapshots.
  const sameId = check(doc({ candidates: [entry("a", {
    quotas: [
      snap("5h", { snapshotId: "snap-shared" }),
      snap("weekly", { snapshotId: "snap-shared" }),
    ],
  })] }), { quotaPolicy: policy });
  assert.deepEqual(sameId.issues, ["quota_snapshot_id_conflict"]);
  assert.equal(sameId.valid, false);
  assert.equal(sameId.normalized, null);
  assert.deepEqual(sameId.claimable, []);
  assert.ok(sameId.candidates.every(c => c.claimable === false));
  assert.deepEqual(decisionFor(sameId, "a").reasons, ["document_invalid"]);

  // The same id across two groups describes two different accounts.
  const acrossGroups = check(doc({ candidates: [
    entry("aaa", { quotas: [snap("5h", { snapshotId: "snap-one" })] }),
    inGroup("bbb", "other-group", ["5h"], { "5h": { snapshotId: "snap-one" } }),
  ] }));
  assert.deepEqual(acrossGroups.issues, ["quota_snapshot_id_conflict"]);
  assert.equal(acrossGroups.valid, false);

  // Distinct ids per group stay valid: nothing is shared, nothing conflicts.
  const distinct = check(doc({ candidates: [entry("aaa"), inGroup("bbb", "other-group")] }));
  assert.deepEqual(distinct.issues, []);
  assert.equal(distinct.valid, true);
  assert.deepEqual(distinct.claimable, ["aaa", "bbb"]);
});

test("a two-window entry normalizes in policy order whatever the input order", () => {
  const reversed = check(doc({ candidates: [entry("a", { quotas: [snap("weekly"), snap("5h")] })] }), {
    quotaPolicy: POLICY_5H_WEEKLY,
  });
  assert.deepEqual(reversed.issues, []);
  assert.equal(reversed.valid, true);
  assert.deepEqual(reversed.normalized.candidates[0].requiredWindows, ["5h", "weekly"]);
  assert.deepEqual(reversed.normalized.candidates[0].quotas.map(q => q.window), ["5h", "weekly"]);
  assert.deepEqual(reversed.normalized.candidates[0].quotas.map(q => q.snapshotId), [
    "snap-5h", "snap-weekly",
  ]);
  assert.deepEqual(reversed.candidates[0].quotaWindows.map(w => w.window), ["5h", "weekly"]);
  assert.deepEqual(reversed.candidates[0].quotaWindows.map(w => w.remainingFraction), [0.7, 0.7]);
});

test("validation is deterministic and never mutates its inputs", () => {
  const deepFreeze = value => {
    if (value && typeof value === "object") {
      for (const inner of Object.values(value)) deepFreeze(inner);
      Object.freeze(value);
    }
    return value;
  };
  const input = deepFreeze(doc({ candidates: [
    entry("a", { quotas: bothWindows() }),
    entry("b", { activeClaims: 1, quotas: bothWindows() }),
  ] }));
  const options = deepFreeze({
    currentGeneration: 3,
    allowQuotaUnknown: false,
    quotaPolicy: POLICY_5H_WEEKLY,
    now: "2026-12-14T08:00:00Z",
  });
  const first = validateManifestV2(input, options);
  const again = validateManifestV2(input, options);
  assert.deepEqual(first, again);
  assert.deepEqual(first.claimable, ["a", "b"]);
  assert.equal(first.normalized.candidates.length, 2);
  // The result is fresh objects, not the frozen input.
  assert.notEqual(first.normalized, input);
  assert.notEqual(first.normalized.candidates[0], input.candidates[0]);
  assert.notEqual(first.normalized.candidates[0].quotas, input.candidates[0].quotas);
});

test("the approved v1 manifest path and digest are unchanged", () => {
  const now = Date.now();
  const iso = ms => new Date(ms).toISOString();
  const v1 = {
    schema_version: "0.1",
    task_id: "task-1",
    revision: 1,
    project_id: "proj-1",
    base_revision: 0,
    assigned_agent_id: "agent-b-02",
    policy_commit: APPROVED_POLICY_COMMIT,
    registry_revision: 1,
    created_at: iso(now - 60_000),
    expires_at: iso(now + 3_600_000),
    status: "ready",
    classification: "L0",
    objective: "Synthetic v1 task",
    input_refs: ["in.txt"],
    authorized_actions: [{ action: "read", target_ref: "in.txt" }],
    forbidden_actions: ["delete"],
    output_location: "out.txt",
    acceptance_criteria: ["done"],
    approval_ref: "approval-1",
  };
  assert.deepEqual(validateManifest(v1), v1);
  // The v1 validator still refuses a v2 document, so v2 never rides the v1 path.
  assert.throws(() => validateManifest(doc()), /Invalid OS task manifest/);
  // ...and the v2 validator refuses a v1 manifest instead of reading it.
  const v2OnV1 = check(v1);
  assert.equal(v2OnV1.valid, false);
  assert.ok(v2OnV1.issues.includes("schema_version_missing"));
  assert.ok(v2OnV1.issues.includes("unknown_field:document.task_id"));
  assert.equal(v2OnV1.normalized, null);

  // Digest binding is untouched: same canonical bytes, same hex, any key order.
  return (async () => {
    assert.equal(await digest({ a: 1, b: [2, 3] }),
      "efbd0040190fb0871831e606c581f8a66db79d8e2bb836745a70051306956070");
    assert.equal(await digest({ b: [2, 3], a: 1 }), await digest({ a: 1, b: [2, 3] }));
    assert.equal(await digest(v1), await digest(Object.fromEntries(Object.entries(v1).reverse())));
  })();
});
