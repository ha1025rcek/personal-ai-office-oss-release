// Task Pool step 3 (lobby #353 / #355): atomic eligible claim, monotonic
// fencing, actualExecutor separation and fail-closed paths.
//
// Run from the repository root with: node test/pool-claim.mjs
// Local Miniflare + synthetic D1 only: no remote D1, no deployment and no
// change to a live environment. The pool is exercised through the real
// HTTP routes against schema.sql + migration 0035.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { unstable_splitSqlQuery } from "wrangler";

const requireWrangler = createRequire(import.meta.resolve("wrangler"));
const { build } = requireWrangler("esbuild");
const { Miniflare, convertV4MiniflareOptions } = requireWrangler("miniflare");
const { outputFiles } = await build({
  entryPoints: ["src/index.ts"], bundle: true, write: false, format: "esm",
  target: "es2022", external: ["node:*", "cloudflare:*"],
  conditions: ["workerd", "worker"],
});
const mf = new Miniflare(convertV4MiniflareOptions({
  script: outputFiles[0].text, modules: true,
  compatibilityDate: "2026-12-01", compatibilityFlags: ["nodejs_compat"],
  d1Databases: ["DB"],
  bindings: { MENTION_NOTIFY_PARTICIPANT_IDS: "" },
  outboundService: () => new Response(null, { status: 403 }),
}));
const seed = spawnSync(process.execPath, ["scripts/seed.mjs"], { encoding: "utf8" });
assert.equal(seed.status, 0);
const tokens = Object.fromEntries(
  seed.stderr.trim().split("\n").map(line => line.split("\t")));
const sha256 = value => createHash("sha256").update(value).digest("hex");
const extraAgents = [];
for (const id of ["agent-b", "shadow"]) {
  tokens[id] = "test-token-" + id;
  extraAgents.push(
    `INSERT INTO participants (id, display_name, kind, is_admin, aliases, token_hash)
       VALUES ('${id}', '${id}', 'agent', 0, '[]', '${sha256(tokens[id])}');
     INSERT OR IGNORE INTO room_members (room_id, participant_id)
       VALUES ('lobby', '${id}');`);
}

async function request(who, path, body) {
  const result = await mf.dispatchFetch("http://localhost/api/" + path, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      ...(who ? { authorization: "Bearer " + tokens[who] } : {}),
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
  return { status: result.status, data: await result.json() };
}
async function api(who, path, body, expected = 200) {
  const { status, data } = await request(who, path, body);
  assert.equal(status, expected,
    `${who} ${path} returned ${status}: ${data.error ?? ""}`);
  return data;
}
async function refused(who, path, body, status, code) {
  const { status: got, data } = await request(who, path, body);
  assert.equal(got, status,
    `${who} ${path} expected ${status} got ${got}: ${data.error ?? ""}`);
  if (code) assert.equal(data.code, code,
    `${who} ${path} expected code ${code} got ${data.code}: ${data.error ?? ""}`);
  return data;
}
const flag = (key, value) => api("user", "admin/flags", { key, value });

/** Work keys used below; every claim needs prior authorization. */
const W = {
  step3: "office:step3",
  author: "office:author",
  proxy: "office:proxy",
  proxyRevoked: "office:proxy-revoked",
  replay: "office:replay",
  quota: "office:quota",
  policy: "office:policy",
  caps: "office:caps",
  role: "office:role",
  effects: "office:effects",
  effectsMissing: "office:effects-missing",
  declared: "office:declared",
  expiry: "office:expiry",
  expiryDeclared: "office:expiry-declared",
  cap: "office:cap",
  assigned: "office:assigned",
  preferred: "office:preferred",
  preferredOpen: "office:preferred-open",
  unavail: "office:unavail",
};

const quotaSnapshot = (group, window, extra = {}) => api("user", "pool/quota-snapshots", {
  quota_group_id: group,
  window,
  status: "ok",
  remaining_fraction: 0.5,
  observed_at: new Date().toISOString(),
  snapshot_id: `snap-${group}-${window}`,
  source: "official_cli",
  ...extra,
}, 201);

async function executor(spec) {
  // Multi-window quota (#389): server policy binds agent-b to 5h+weekly
  // and every group starts with fresh ok snapshots, unless the case
  // under test opts out with quota: "none" and posts its own.
  await api("user", "pool/quota-policies", {
    provider: "agent-b", required_windows: ["5h", "weekly"], ttl_seconds: 1800,
  }, 201);
  if (spec.quota !== "none") {
    const group = spec.group ?? spec.pool;
    await quotaSnapshot(group, "5h");
    await quotaSnapshot(group, "weekly");
  }
  return api("user", "pool/executors", {
    actual_executor_id: spec.id,
    participant_id: spec.owner,
    provider: "agent-b",
    model: spec.model ?? "sonnet",
    account_pool: spec.pool,
    quota_group_id: spec.group ?? spec.pool,
    roles: spec.roles ?? ["reviewer"],
    capabilities: spec.caps ?? ["typescript"],
    approval_profiles: spec.profiles ?? { review_pr: "autonomous" },
    available: spec.available ?? true,
    ...(spec.headroom === "omit" ? {} : { quota_headroom: spec.headroom ?? true }),
    max_concurrent_claims: spec.cap ?? null,
    registry_revision: spec.rev ?? 1,
  }, 201);
}

let registered = 0;
function work(spec) {
  registered += 1;
  return api("user", "pool", {
    work_key: spec.key,
    revision: spec.revision ?? 1,
    assignment_mode: spec.mode ?? "open",
    ...(spec.mode === "assigned" ? { assigned_participant_id: spec.assigned } : {}),
    ...(spec.mode === "preferred"
      ? { preferred_participant_ids: spec.preferred, preferred_until: spec.until }
      : {}),
    eligible_roles: spec.roles ?? [],
    required_capabilities: spec.caps ?? ["typescript"],
    required_actions: spec.actions ?? ["review_pr"],
    ...(spec.author ? { author_participant_id: spec.author } : {}),
    max_concurrent_claims: spec.taskCap ?? null,
    max_retries: spec.retries ?? 0,
    side_effects: spec.effects ?? "none",
    ...(spec.expires ? { expires_at: spec.expires } : {}),
  }, 201);
}

const claimBody = (spec = {}) => ({
  task_revision: spec.revision ?? 1,
  actual_executor_id: spec.executor,
  ...(spec.lease === undefined ? {} : { lease_seconds: spec.lease }),
  ...(spec.request === undefined ? {} : { claim_request_id: spec.request }),
});
const claim = (who, key, spec = {}) => api(who, `pool/${key}/claim`, claimBody(spec));
const leaseBody = (task, extra = {}) => ({
  task_revision: task.revision,
  claim_id: task.claimId,
  fence_generation: task.fenceGeneration,
  ...extra,
});

try {
  const db = await mf.getD1Database("DB");
  for (const source of [readFileSync("schema.sql", "utf8"), seed.stdout, ...extraAgents]) {
    await db.batch(unstable_splitSqlQuery(source).map(sql => db.prepare(sql)));
  }
  const count = async table =>
    (await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first()).n;
  const readTask = async (key, revision = 1) =>
    (await db.prepare(`SELECT * FROM pool_tasks WHERE work_key = ? AND revision = ?`)
      .bind(key, revision).first());

  // ---------------------------------------------------------------- //
  // 0. The pool is separate: registration alone creates no v1 work.
  // ---------------------------------------------------------------- //
  const baselineFlags = (await api("user", "admin/flags")).flags;
  assert.equal(baselineFlags.pool_claims_enabled, "0", "pool execution starts disabled");
  assert.equal(baselineFlags.dispatcher_enabled, "0", "v1 dispatcher still off");
  assert.deepEqual((await api("user", "tasks")).tasks, []);

  // ---------------------------------------------------------------- //
  // 1. Operator-only registration (fail-closed)
  // ---------------------------------------------------------------- //
  await refused("muse", "pool", { work_key: W.step3, revision: 1 }, 403, "operator_required");
  await refused(null, "pool", { work_key: W.step3, revision: 1 }, 401);
  await refused("user", "pool", { work_key: W.step3, revision: 1, surprise: 1 }, 400, "unsupported_field");
  await refused("user", "pool", { work_key: "NoColon", revision: 1 }, 400, "invalid_work_key");
  await refused("user", "pool", { work_key: W.step3, revision: 0 }, 400, "invalid_revision");
  await refused("user", "pool",
    { work_key: W.step3, revision: 1, assignment_mode: "assigned" }, 400, "assigned_participant_missing");
  await refused("user", "pool",
    { work_key: W.step3, revision: 1, assignment_mode: "preferred" }, 400,
    "preferred_participants_missing");
  await refused("user", "pool",
    { work_key: W.step3, revision: 1, side_effects: "maybe" }, 400, "invalid_side_effects");
  await refused("user", "pool", {
    work_key: W.step3, revision: 1, eligible_roles: ["Reviewer!"],
  }, 400, "invalid_eligible_roles");
  await refused("user", "pool/executors",
    { actual_executor_id: "x", participant_id: "muse" }, 400, "invalid_provider");
  await refused("user", "pool/executors", {
    actual_executor_id: "ghost", participant_id: "user", provider: "agent-b",
    account_pool: "p", quota_group_id: "p",
  }, 400, "unknown_participant_id");
  await refused("user", "pool/authorizations",
    { work_key: W.step3, participant_id: "muse", authorized: "yes", policy_ref: "p" },
    400, "invalid_authorized");
  assert.equal(await count("pool_tasks"), 0);
  assert.equal(await count("pool_executors"), 0);

  // ---------------------------------------------------------------- //
  // 2. Server-side executor facts
  // ---------------------------------------------------------------- //
  const E = {
    muse: "muse-agent-b",
    duet: "duet-agent-b",
    dry: "duet-openai",
    cap: "duet-cap",
    "agent-b": "agent-b-main",
    shadow: "shadow-agent-b",
    off: "muse-off",
    noHeadroom: "agent-b-default",
  };
  await executor({ id: E.muse, owner: "muse", pool: "anthropic-main" });
  await executor({ id: E.duet, owner: "duet", pool: "anthropic-main" });
  await executor({ id: E.dry, owner: "duet", pool: "openai-shared", headroom: false });
  await executor({ id: E.cap, owner: "duet", pool: "cap-pool", cap: 1 });
  await executor({ id: E["agent-b"], owner: "agent-b", pool: "anthropic-alt" });
  await executor({ id: E.shadow, owner: "shadow", pool: "shadow-pool" });
  await executor({ id: E.off, owner: "muse", pool: "muse-sleep", available: false });
  // No explicit quota_headroom: the fail-closed default is "no headroom".
  const defaultExecutor = await executor({
    id: E.noHeadroom, owner: "agent-b", pool: "default-pool", headroom: "omit",
  });
  assert.equal(defaultExecutor.executor.quotaHeadroom, false);
  assert.equal(defaultExecutor.executor.available, true);
  // Registry revisions are monotonic: a newer record is accepted, an
  // older one can never silently roll facts back.
  await executor({ id: E.muse, owner: "muse", pool: "anthropic-main", rev: 2, headroom: true });
  await refused("user", "pool/executors", {
    actual_executor_id: E.muse, participant_id: "muse", provider: "agent-b",
    account_pool: "anthropic-main", quota_group_id: "anthropic-main",
    quota_headroom: true, registry_revision: 1,
  }, 409, "stale_registry_revision");

  // ---------------------------------------------------------------- //
  // 3. Server-side authorization per work key (shadow stays out)
  // ---------------------------------------------------------------- //
  for (const key of Object.values(W)) {
    for (const who of ["muse", "duet", "agent-b"]) {
      const granted = await api("user", "pool/authorizations",
        { work_key: key, participant_id: who, authorized: true, policy_ref: "policy:#355" });
      assert.equal(granted.authorization.authorized, true);
    }
  }
  // Revocation is a server-side fact, never a claim-request field.
  const revoked = await api("user", "pool/authorizations",
    { work_key: W.step3, participant_id: "agent-b", authorized: false, policy_ref: "policy:#355" });
  assert.equal(revoked.authorization.authorized, false);
  assert.ok(revoked.authorization.revokedAt);

  // ---------------------------------------------------------------- //
  // 4. Work registration
  // ---------------------------------------------------------------- //
  await work({ key: W.step3, retries: 2 });
  await work({ key: W.step3, revision: 1, retries: 2 }); // idempotent repeat (not counted)
  registered -= 1;
  await refused("user", "pool",
    { work_key: W.step3, revision: 1, required_actions: [], max_retries: 2 },
    409, "pool_revision_conflict");
  await work({ key: W.author, author: "muse" });
  for (const key of [W.proxy, W.proxyRevoked, W.quota]) await work({ key });
  await work({ key: W.replay, retries: 2 });
  await work({ key: W.policy, actions: ["deploy"] });
  await work({ key: W.caps, caps: ["rust"] });
  await work({ key: W.role, roles: ["builder"] });
  await work({ key: W.effects, retries: 2 });
  await work({ key: W.effectsMissing, retries: 2 });
  await work({ key: W.declared, retries: 2, effects: "declared" });
  await work({ key: W.expiry, retries: 2 });
  await work({ key: W.expiry, revision: 2, retries: 2 });
  await work({ key: W.expiryDeclared, retries: 2, effects: "declared" });
  await work({ key: W.cap, revision: 1 });
  await work({ key: W.cap, revision: 2 });
  await work({ key: W.assigned, mode: "assigned", assigned: "muse" });
  await work({
    key: W.preferred, mode: "preferred", preferred: ["agent-b"],
    until: new Date(Date.now() + 3_600_000).toISOString(),
  });
  await work({
    key: W.preferredOpen, mode: "preferred", preferred: ["agent-b"], retries: 2,
    until: new Date(Date.now() - 60_000).toISOString(),
  });
  await work({ key: W.unavail });

  // Registration still created no v1 task, approval or delivery.
  assert.equal(await count("tasks"), 0);
  assert.equal(await count("approvals"), 0);
  assert.equal(await count("delivery_outbox"), 0);
  assert.equal(await count("pool_tasks"), registered);

  // ---------------------------------------------------------------- //
  // 5. Disabled by default: every execution route fails closed
  // ---------------------------------------------------------------- //
  const listed = (await api("duet", "pool")).tasks;
  const listedKeys = new Set(listed.map(task => task.workKey));
  for (const key of Object.values(W)) assert.ok(listedKeys.has(key), "missing " + key);
  assert.equal(listed.find(task => task.workKey === W.step3).claimId, null,
    "reads never expose a fence");
  await refused("muse", `pool/${W.step3}/claim`,
    claimBody({ executor: E.muse }), 503, "pool_disabled");
  await flag("pool_claims_enabled", 1);
  assert.equal((await api("user", "admin/flags")).flags.pool_claims_enabled, "1");

  // ---------------------------------------------------------------- //
  // 6. Atomic claim, one winner, and the fence it returns
  // ---------------------------------------------------------------- //
  const first = (await claim("muse", W.step3, { executor: E.muse })).task;
  assert.equal(first.status, "claimed");
  assert.equal(first.claimedBy, "muse");
  assert.equal(first.actualExecutor.actualExecutorId, E.muse);
  assert.equal(first.actualExecutor.accountPool, "anthropic-main");
  assert.equal(first.proxyClaim, false);
  assert.equal(first.fenceGeneration, 1);
  assert.ok(first.claimId, "the winner receives its fence");
  // The loser of a later attempt learns nothing about the fence.
  const loser = await refused("duet", `pool/${W.step3}/claim`,
    claimBody({ executor: E.duet }), 409, "already_claimed");
  assert(!JSON.stringify(loser).includes(first.claimId));
  assert.equal((await api("duet", `pool/${W.step3}`)).task.claimId, null);

  // Concurrent double claim: exactly one 200, one clean 409.
  const raceWho = ["muse", "duet"];
  const raceExecutors = [E.muse, E.duet];
  const race = await Promise.all(raceWho.map((who, index) =>
    request(who, `pool/${W.replay}/claim`, claimBody({ executor: raceExecutors[index] }))));
  const winners = race.filter(result => result.status === 200);
  const conflicted = race.filter(result => result.status === 409);
  assert.equal(winners.length, 1, "exactly one concurrent claimer wins");
  assert.equal(conflicted.length, 1, "the other fails cleanly");
  assert.equal(conflicted[0].data.code, "already_claimed");
  const raceRow = await readTask(W.replay);
  assert.equal(raceRow.status, "claimed");
  assert.equal(raceRow.fence_generation, 1);
  const raceWinner = race.findIndex(result => result.status === 200);
  const raceTask = race[raceWinner].data.task;
  await api(raceWho[raceWinner], `pool/${W.replay}/release`,
    leaseBody(raceTask, { side_effects: "none" }));

  // Exact replay recovers the same fence; a different request id does not.
  const replayClaim = (await claim("agent-b", W.replay, {
    executor: E["agent-b"], request: "runner-req-1",
  })).task;
  const replayed = (await claim("agent-b", W.replay, {
    executor: E["agent-b"], request: "runner-req-1",
  })).task;
  assert.equal(replayed.claimId, replayClaim.claimId);
  assert.equal(replayed.fenceGeneration, replayClaim.fenceGeneration);
  await refused("agent-b", `pool/${W.replay}/claim`,
    claimBody({ executor: E["agent-b"], request: "runner-req-2" }), 409, "already_claimed");
  await api("agent-b", `pool/${W.replay}/release`,
    leaseBody(replayClaim, { side_effects: "none" }));

  // ---------------------------------------------------------------- //
  // 7. Fencing: every later transition must present the live fence
  // ---------------------------------------------------------------- //
  const hb = await api("muse", `pool/${W.step3}/heartbeat`,
    leaseBody(first, { lease_seconds: 600 }));
  assert.equal(hb.task.status, "claimed");
  await refused("muse", `pool/${W.step3}/heartbeat`,
    { ...leaseBody(first), fence_generation: first.fenceGeneration + 1 }, 409, "stale_fence");
  await refused("muse", `pool/${W.step3}/complete`,
    { ...leaseBody(first), claim_id: "00000000-0000-4000-8000-000000000000" }, 409, "stale_fence");
  await refused("muse", `pool/${W.step3}/release`,
    { ...leaseBody(first), side_effects: "none", claim_id: "forged" }, 409, "stale_fence");
  // Only the claim holder may move the lease.
  await refused("duet", `pool/${W.step3}/complete`, leaseBody(first), 403, "not_claim_holder");

  // A clean release returns the work to the pool and bumps the generation;
  // the old fence is then stale even for the same participant.
  const released = (await api("muse", `pool/${W.step3}/release`,
    leaseBody(first, { side_effects: "none" }))).task;
  assert.equal(released.status, "pending");
  assert.equal(released.retryCount, 1);
  assert.equal(released.claimId, null);
  const second = (await claim("duet", W.step3, { executor: E.duet })).task;
  assert.equal(second.fenceGeneration, 2, "the fence is monotonic");
  await refused("muse", `pool/${W.step3}/complete`, leaseBody(first), 409, "stale_fence");
  const completed = (await api("duet", `pool/${W.step3}/complete`, leaseBody(second))).task;
  assert.equal(completed.status, "completed");
  await refused("duet", `pool/${W.step3}/heartbeat`, leaseBody(second), 409, "not_claimed");
  // Completion closes the work: nobody else can claim it.
  await refused("agent-b", `pool/${W.step3}/claim`,
    claimBody({ executor: E["agent-b"] }), 409, "task_completed");

  // ---------------------------------------------------------------- //
  // 8. Unknown side effects never return to the pool
  // ---------------------------------------------------------------- //
  const effects = (await claim("muse", W.effects, { executor: E.muse })).task;
  // A missing side_effects report is unknown, never "none".
  const missingClaim = (await claim("agent-b", W.effectsMissing, { executor: E["agent-b"] })).task;
  const blockedByMissing = (await api("agent-b", `pool/${W.effectsMissing}/release`,
    leaseBody(missingClaim))).task;
  assert.equal(blockedByMissing.status, "blocked");
  assert.equal(blockedByMissing.terminalReason, "execution_unknown");

  const unknownRelease = (await api("muse", `pool/${W.effects}/release`,
    leaseBody(effects, { side_effects: "unknown" }))).task;
  assert.equal(unknownRelease.status, "blocked");
  assert.equal(unknownRelease.terminalReason, "execution_unknown");
  assert.deepEqual(unknownRelease.excluded.actualExecutors, [E.muse]);
  assert.deepEqual(unknownRelease.excluded.accountPools, ["anthropic-main"]);
  assert.deepEqual(unknownRelease.excluded.participantIds, ["muse"]);
  // A blocked item refuses every further claim.
  await refused("agent-b", `pool/${W.effects}/claim`,
    claimBody({ executor: E["agent-b"] }), 409, "task_blocked");

  // The only way back is an explicit operator resolve; then the executor
  // identity and its whole account pool stay excluded from the review.
  const resolved = (await api("user", `pool/${W.effects}/resolve`,
    { task_revision: 1, resolution: "released" })).task;
  assert.equal(resolved.status, "pending");
  await refused("duet", `pool/${W.effects}/claim`,
    claimBody({ executor: E.duet }), 409, "reviewer_excluded");
  await refused("muse", `pool/${W.effects}/claim`,
    claimBody({ executor: E.muse }), 409, "reviewer_excluded");
  const cleanPool = (await claim("agent-b", W.effects, { executor: E["agent-b"] })).task;
  assert.equal(cleanPool.status, "claimed");
  // A side-effect-free release *is* allowed back to the pool.
  const repooled = (await api("agent-b", `pool/${W.effects}/release`,
    leaseBody(cleanPool, { side_effects: "none" }))).task;
  assert.equal(repooled.status, "pending");
  assert.equal(repooled.terminalReason, null);

  // Work that declares effects can never be re-pooled by a release report.
  const declared = (await claim("muse", W.declared, { executor: E.muse })).task;
  const declaredRelease = (await api("muse", `pool/${W.declared}/release`,
    leaseBody(declared, { side_effects: "none" }))).task;
  assert.equal(declaredRelease.status, "blocked");
  assert.equal(declaredRelease.terminalReason, "side_effects_declared");
  await refused("user", `pool/${W.declared}/resolve`,
    { task_revision: 1, resolution: "maybe" }, 400, "invalid_resolution");

  // ---------------------------------------------------------------- //
  // 9. An expired lease: side-effect-free work recovers, declared does not
  // ---------------------------------------------------------------- //
  const expiredDeclared = (await claim("muse", W.expiryDeclared, { executor: E.muse, lease: 1 })).task;
  assert.equal(expiredDeclared.status, "claimed");
  const shortLived = (await claim("agent-b", W.expiry, { executor: E["agent-b"], lease: 1, revision: 2 })).task;
  assert.ok(shortLived.claimId);
  await sleep(1600);
  await refused("agent-b", `pool/${W.expiry}/heartbeat`, leaseBody(shortLived), 409, "lease_expired");
  // Declared effects: the expired claim blocks as execution_unknown.
  await refused("duet", `pool/${W.expiryDeclared}/claim`,
    claimBody({ executor: E.duet }), 409, "task_blocked");
  // Side-effect-free: the interrupted attempt counts a retry and is
  // claimable again, with a higher generation.
  const recovered = (await claim("duet", W.expiry, { executor: E.duet, revision: 2 })).task;
  assert.equal(recovered.retryCount, 1);
  assert.equal(recovered.fenceGeneration, 2);
  await api("duet", `pool/${W.expiry}/complete`, leaseBody(recovered));

  // ---------------------------------------------------------------- //
  // 10. actualExecutor vs claimed_by: a proxy needs a live delegation
  // ---------------------------------------------------------------- //
  // Without any delegation the proxy is refused before execution.
  await refused("duet", `pool/${W.proxy}/claim`,
    claimBody({ executor: E["agent-b"] }), 403, "delegation_not_approved");

  const pendingApproval = (await api("muse", "approvals", {
    kind: "delegation",
    title: "Proxy claim for agent-b-main",
    body: "duet claims on behalf of agent-b's executor",
    payload: {
      proxy_participant_id: "duet",
      actual_executor_id: E["agent-b"],
      work_key: W.proxyRevoked,
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    },
  }, 201)).approval;
  // An unapproved delegation cannot be bound.
  await refused("user", "pool/delegations",
    { approval_ref: pendingApproval.id }, 403, "delegation_not_approved");
  await api("user", `approvals/${pendingApproval.id}/decision`, { decision: "approve" });
  const delegation = (await api("user", "pool/delegations",
    { approval_ref: pendingApproval.id }, 201)).delegation;
  assert.equal(delegation.proxyParticipantId, "duet");
  assert.equal(delegation.actualExecutorId, E["agent-b"]);
  assert.equal(delegation.workKey, W.proxyRevoked);
  // A delegation is scoped to its approved work key.
  await refused("duet", `pool/${W.proxy}/claim`,
    claimBody({ executor: E["agent-b"] }), 403, "delegation_not_approved");
  // Revoking it closes the path immediately.
  await api("user", `pool/delegations/${delegation.id}`, {});
  await refused("duet", `pool/${W.proxyRevoked}/claim`,
    claimBody({ executor: E["agent-b"] }), 403, "delegation_not_approved");
  // Mismatched terms are refused.
  await refused("user", "pool/delegations",
    { approval_ref: pendingApproval.id, work_key: W.proxy }, 409, "delegation_approval_mismatch");

  // A live delegation records the caller and the executor separately.
  const liveApproval = (await api("muse", "approvals", {
    kind: "delegation",
    title: "Proxy claim for agent-b-main",
    body: "duet claims on behalf of agent-b's executor",
    payload: {
      proxy_participant_id: "duet",
      actual_executor_id: E["agent-b"],
      work_key: W.proxy,
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    },
  }, 201)).approval;
  await api("user", `approvals/${liveApproval.id}/decision`, { decision: "approve" });
  await api("user", "pool/delegations", { approval_ref: liveApproval.id }, 201);
  const proxied = (await claim("duet", W.proxy, { executor: E["agent-b"] })).task;
  assert.equal(proxied.claimedBy, "duet");
  assert.equal(proxied.actualExecutor.actualExecutorId, E["agent-b"]);
  assert.notEqual(proxied.claimedBy, proxied.actualExecutor.actualExecutorId);
  assert.equal(proxied.proxyClaim, true);
  assert.equal(proxied.delegationRef, liveApproval.id);
  const proxiedRow = await readTask(W.proxy);
  assert.equal(proxiedRow.claimed_by, "duet");
  assert.equal(proxiedRow.actual_executor_id, E["agent-b"]);
  assert.equal(proxiedRow.account_pool, "anthropic-alt");
  await api("duet", `pool/${W.proxy}/complete`, leaseBody(proxied));

  // 10b. The recorded delegation_ref is evidence, so it must name the
  // delegation that actually admitted the claim. A newer delegation for
  // the same proxy and executor but scoped to other work must not be
  // recorded: the claim statement selects under the same live predicate
  // (scope, expiry, approved human-admin approval), not a pre-read.
  const evidenceKey = "office:proxy-evidence";
  for (const who of ["duet", "agent-b"]) {
    await api("user", "pool/authorizations",
      { work_key: evidenceKey, participant_id: who, authorized: true,
        policy_ref: "policy:#355" });
  }
  await work({ key: evidenceKey });
  const bindDelegation = async workKey => {
    const approval = (await api("muse", "approvals", {
      kind: "delegation",
      title: "Proxy evidence for agent-b-main",
      body: "duet claims on behalf of agent-b's executor",
      payload: {
        proxy_participant_id: "duet",
        actual_executor_id: E["agent-b"],
        work_key: workKey,
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      },
    }, 201)).approval;
    await api("user", `approvals/${approval.id}/decision`, { decision: "approve" });
    await api("user", "pool/delegations", { approval_ref: approval.id }, 201);
    return approval;
  };
  const evidenceApproval = await bindDelegation(evidenceKey);
  const decoyApproval = await bindDelegation(W.proxyRevoked);
  // Make the out-of-scope decoy unambiguously the newest row, so a
  // newest-first pre-read would record it.
  await db.prepare(
    `UPDATE pool_delegations SET created_at = '2999-01-01T00:00:00.000Z'
      WHERE approval_ref = ?`).bind(decoyApproval.id).run();
  const evidenceClaim = (await claim("duet", evidenceKey, { executor: E["agent-b"] })).task;
  assert.equal(evidenceClaim.proxyClaim, true);
  assert.equal(evidenceClaim.delegationRef, evidenceApproval.id,
    "delegation_ref names the in-scope delegation, not the newest row");
  await api("duet", `pool/${evidenceKey}/complete`, leaseBody(evidenceClaim));

  // ---------------------------------------------------------------- //
  // 11. Reviewer separation: author, executor identity, account pool
  // ---------------------------------------------------------------- //
  // The author `muse` wrote this work, so neither its executor nor any
  // other executor sharing `anthropic-main` may claim (or review) it.
  await refused("muse", `pool/${W.author}/claim`,
    claimBody({ executor: E.muse }), 409, "author_excluded");
  const authorRow = await readTask(W.author);
  assert.ok(JSON.parse(authorRow.excluded_account_pools).includes("anthropic-main"),
    "the author's whole account pool is excluded");
  assert.ok(JSON.parse(authorRow.excluded_actual_executors).includes(E.muse));
  assert.deepEqual(JSON.parse(authorRow.excluded_participant_ids), ["muse"]);
  await refused("duet", `pool/${W.author}/claim`,
    claimBody({ executor: E.duet }), 409, "reviewer_excluded");
  const otherPool = (await claim("agent-b", W.author, { executor: E["agent-b"] })).task;
  assert.equal(otherPool.status, "claimed");
  await api("agent-b", `pool/${W.author}/release`,
    leaseBody(otherPool, { side_effects: "none" }));

  // ---------------------------------------------------------------- //
  // 12. Fail-closed eligibility dimensions
  // ---------------------------------------------------------------- //
  // An unapproved participant cannot claim even with a valid token and a
  // registered, otherwise eligible executor.
  await refused("shadow", `pool/${W.quota}/claim`,
    claimBody({ executor: E.shadow }), 403, "not_authorized");
  // Revoking a server-side authorization closes the work immediately.
  await api("user", "pool/authorizations",
    { work_key: W.unavail, participant_id: "agent-b", authorized: false, policy_ref: "policy:#355" });
  await refused("agent-b", `pool/${W.unavail}/claim`,
    claimBody({ executor: E["agent-b"] }), 403, "not_authorized");
  await refused("muse", `pool/${W.quota}/claim`,
    { task_revision: 1, actual_executor_id: "ghost-executor" }, 403, "executor_unknown");
  await refused("duet", `pool/${W.quota}/claim`,
    claimBody({ executor: E.dry }), 409, "no_quota_headroom");
  await refused("agent-b", `pool/${W.quota}/claim`,
    claimBody({ executor: E.noHeadroom }), 409, "no_quota_headroom");
  await refused("agent-b", `pool/${W.policy}/claim`,
    claimBody({ executor: E["agent-b"] }), 409, "action_unverified");
  await refused("agent-b", `pool/${W.caps}/claim`,
    claimBody({ executor: E["agent-b"] }), 409, "missing_capability");
  await refused("agent-b", `pool/${W.role}/claim`,
    claimBody({ executor: E["agent-b"] }), 409, "role_not_matched");
  await refused("muse", `pool/${W.unavail}/claim`,
    claimBody({ executor: E.off }), 409, "unavailable");

  // Assignment mode and preferred grace.
  await refused("duet", `pool/${W.assigned}/claim`,
    claimBody({ executor: E.duet }), 409, "assigned_to_other");
  const assigned = (await claim("muse", W.assigned, { executor: E.muse })).task;
  assert.equal(assigned.claimedBy, "muse");
  await api("muse", `pool/${W.assigned}/release`, leaseBody(assigned, { side_effects: "none" }));
  await refused("muse", `pool/${W.preferred}/claim`,
    claimBody({ executor: E.muse }), 409, "preferred_grace_active");
  const preferred = (await claim("agent-b", W.preferred, { executor: E["agent-b"] })).task;
  assert.equal(preferred.claimedBy, "agent-b");
  // A clean release with no retries left blocks as retries_exhausted and
  // poisons nothing: only unknown effects exclude an identity.
  const exhaustedClean = (await api("agent-b", `pool/${W.preferred}/release`,
    leaseBody(preferred, { side_effects: "none" }))).task;
  assert.equal(exhaustedClean.status, "blocked");
  assert.equal(exhaustedClean.terminalReason, "retries_exhausted");
  assert.deepEqual(exhaustedClean.excluded.actualExecutors, []);
  assert.deepEqual(exhaustedClean.excluded.accountPools, []);
  // An expired grace opens the work to everyone.
  const openGrace = (await claim("muse", W.preferredOpen, { executor: E.muse })).task;
  assert.equal(openGrace.claimedBy, "muse");
  await api("muse", `pool/${W.preferredOpen}/release`, leaseBody(openGrace, { side_effects: "none" }));

  // The per-executor concurrent claim cap.
  const capOne = (await claim("duet", W.cap, { executor: E.cap, revision: 1 })).task;
  assert.equal(capOne.status, "claimed");
  await refused("duet", `pool/${W.cap}/claim`,
    claimBody({ executor: E.cap, revision: 2 }), 409, "active_claims_at_cap");
  await api("duet", `pool/${W.cap}/complete`, leaseBody(capOne));

  // ---------------------------------------------------------------- //
  // 13. Operator resolve and cancel
  // ---------------------------------------------------------------- //
  await api("user", `pool/${W.declared}/resolve`,
    { task_revision: 1, resolution: "failed", reason: "reviewed-no-resume" });
  const declaredRow = await readTask(W.declared);
  assert.equal(declaredRow.status, "failed");
  assert.equal(declaredRow.terminal_reason, "reviewed-no-resume");
  const cancelled = (await api("user", `pool/${W.preferredOpen}/cancel`,
    { task_revision: 1 })).task;
  assert.equal(cancelled.status, "cancelled");
  await refused("muse", `pool/${W.preferredOpen}/cancel`, { task_revision: 1 }, 403, "operator_required");

  // ---------------------------------------------------------------- //
  // 14. Turning the pool off stops every lease transition
  // ---------------------------------------------------------------- //
  const liveClaim = (await claim("muse", W.unavail, { executor: E.muse })).task;
  assert.equal(liveClaim.status, "claimed");
  await flag("pool_claims_enabled", 0);
  await refused("muse", `pool/${W.unavail}/heartbeat`, leaseBody(liveClaim), 503, "pool_disabled");
  await refused("muse", `pool/${W.unavail}/complete`, leaseBody(liveClaim), 503, "pool_disabled");
  await refused("muse", `pool/${W.unavail}/release`,
    leaseBody(liveClaim, { side_effects: "unknown" }), 503, "pool_disabled");
  await refused("duet", `pool/${W.quota}/claim`,
    claimBody({ executor: E.duet }), 503, "pool_disabled");
  await flag("pool_claims_enabled", 1);

  // ---------------------------------------------------------------- //
  // 14b. A work deadline is a claim predicate, not just bookkeeping.
  // The deadline is moved into the past directly (no sleep, no flake),
  // and recoverPoolLeases is sabotaged with a trigger so its
  // terminalize cannot run: the atomic claim WHERE alone must refuse.
  // Removing the expires_at predicate makes this claim succeed.
  // ---------------------------------------------------------------- //
  await api("user", "pool/authorizations",
    { work_key: "office:deadline", participant_id: "muse", authorized: true, policy_ref: "policy:#355" });
  await work({
    key: "office:deadline", retries: 2,
    expires: new Date(Date.now() + 3_600_000).toISOString(),
  });
  await db.prepare(
    `UPDATE pool_tasks SET expires_at = ? WHERE work_key = 'office:deadline'`)
    .bind(new Date(Date.now() - 60_000).toISOString()).run();
  await db.prepare(
    `CREATE TRIGGER sabotage_recover BEFORE UPDATE OF status ON pool_tasks
       WHEN NEW.status = 'blocked'
       BEGIN SELECT RAISE(ABORT, 'recover sabotaged for 14b'); END`).run();
  try {
    await refused("muse", "pool/office:deadline/claim",
      claimBody({ executor: E.muse }), 409, "task_expired");
    const isolated = await readTask("office:deadline");
    assert.equal(isolated.status, "pending",
      "recover was sabotaged, so only the claim predicate refused");
    assert.equal(isolated.fence_generation, 0);
    assert.equal(isolated.claimed_by, null);
    assert.equal(isolated.claim_id, null);
  } finally {
    await db.prepare(`DROP TRIGGER sabotage_recover`).run();
  }
  // With recover restored, the same claim terminalizes the row.
  await refused("muse", "pool/office:deadline/claim",
    claimBody({ executor: E.muse }), 409, "task_expired");
  const deadlineRow = await readTask("office:deadline");
  assert.equal(deadlineRow.status, "blocked");
  assert.equal(deadlineRow.terminal_reason, "task_expired");
  assert.equal(deadlineRow.fence_generation, 0);
  assert.equal(deadlineRow.claimed_by, null);
  assert.equal(deadlineRow.claim_id, null);

  // ---------------------------------------------------------------- //
  // 14c. Reviewer separation is dynamic, not a registration snapshot.
  // Executor identities an excluded participant registers AFTER the
  // work was registered still exclude every claimant sharing their
  // account pool or quota group; removing the live join in the claim
  // predicate makes both claims below succeed.
  // ---------------------------------------------------------------- //
  await api("user", "pool/authorizations",
    { work_key: "office:dynamic-exclusion", participant_id: "agent-b",
      authorized: true, policy_ref: "policy:#355" });
  await work({ key: "office:dynamic-exclusion", author: "shadow" });
  const dynamicRow = await readTask("office:dynamic-exclusion");
  assert.ok(!JSON.parse(dynamicRow.excluded_account_pools).includes("late-shared"),
    "the late pool is absent from the registration snapshot");
  await executor({ id: "shadow-late", owner: "shadow", pool: "late-shared" });
  await executor({ id: "agent-b-late-pool", owner: "agent-b", pool: "late-shared",
    group: "agent-b-only-group" });
  await refused("agent-b", "pool/office:dynamic-exclusion/claim",
    claimBody({ executor: "agent-b-late-pool" }), 409, "reviewer_excluded");
  await executor({ id: "shadow-late-group", owner: "shadow",
    pool: "shadow-only-pool", group: "late-group" });
  await executor({ id: "agent-b-late-group", owner: "agent-b",
    pool: "agent-b-only-pool", group: "late-group" });
  await refused("agent-b", "pool/office:dynamic-exclusion/claim",
    claimBody({ executor: "agent-b-late-group" }), 409, "reviewer_excluded");
  const dynamicAfter = await readTask("office:dynamic-exclusion");
  assert.equal(dynamicAfter.status, "pending");
  assert.equal(dynamicAfter.fence_generation, 0);
  // Control: an unrelated pool and group still claims the same work.
  await executor({ id: "agent-b-clean", owner: "agent-b", pool: "clean-pool" });
  const dynamicClaim = await claim("agent-b", "office:dynamic-exclusion",
    { executor: "agent-b-clean" });
  assert.equal(dynamicClaim.task.status, "claimed");
  assert.equal(dynamicClaim.task.actualExecutor.actualExecutorId, "agent-b-clean");


  // ---------------------------------------------------------------- //
  // 14d. Multi-window quota wiring (#389): every required window must
  // be present, fresh and ok in the atomic claim predicate. One bad
  // window refuses the claim with a per-window reason; reporting only
  // the healthy window (missing) refuses it too.
  // ---------------------------------------------------------------- //
  await api("user", "pool/authorizations",
    { work_key: "office:quota-windows", participant_id: "agent-b",
      authorized: true, policy_ref: "policy:#389" });
  await work({ key: "office:quota-windows" });
  await executor({ id: "quota-case", owner: "agent-b", pool: "quota-pool" });
  const inAnHour = new Date(Date.now() + 3600_000).toISOString();
  await quotaSnapshot("quota-pool", "weekly", {
    status: "exhausted", remaining_fraction: 0, reset_at: inAnHour,
    snapshot_id: "snap-quota-pool-weekly-exhausted",
  });
  const exhausted = await refused("agent-b", "pool/office:quota-windows/claim",
    claimBody({ executor: "quota-case" }), 409, "quota_exhausted");
  assert.ok(exhausted.error.includes("quota_exhausted:weekly"));
  await quotaSnapshot("quota-pool", "weekly", {
    status: "unknown", remaining_fraction: null,
    snapshot_id: "snap-quota-pool-weekly-unknown",
  });
  const unknown = await refused("agent-b", "pool/office:quota-windows/claim",
    claimBody({ executor: "quota-case" }), 409, "quota_unknown");
  assert.ok(unknown.error.includes("quota_unknown:weekly"));
  // Missing window: only the healthy 5h snapshot exists.
  await executor({ id: "quota-missing", owner: "agent-b", pool: "quota-missing-pool",
    quota: "none" });
  await quotaSnapshot("quota-missing-pool", "5h");
  const missing = await refused("agent-b", "pool/office:quota-windows/claim",
    claimBody({ executor: "quota-missing" }), 409, "quota_missing");
  assert.ok(missing.error.includes("quota_missing:weekly"));
  // Stale window: weekly observed beyond the 1800s policy TTL.
  await executor({ id: "quota-stale", owner: "agent-b", pool: "quota-stale-pool",
    quota: "none" });
  await quotaSnapshot("quota-stale-pool", "5h");
  await quotaSnapshot("quota-stale-pool", "weekly", {
    observed_at: new Date(Date.now() - 3600_000).toISOString(),
  });
  const stale = await refused("agent-b", "pool/office:quota-windows/claim",
    claimBody({ executor: "quota-stale" }), 409, "quota_stale");
  assert.ok(stale.error.includes("quota_stale:weekly"));
  // No server policy for the provider: fail closed, never assume.
  await api("user", "pool/executors", {
    actual_executor_id: "quota-nopolicy", participant_id: "agent-b",
    provider: "other", model: "sonnet", account_pool: "quota-pool",
    quota_group_id: "quota-pool", roles: ["reviewer"],
    capabilities: ["typescript"],
    approval_profiles: { review_pr: "autonomous" },
    available: true, quota_headroom: true, max_concurrent_claims: null,
    registry_revision: 1,
  }, 201);
  await refused("agent-b", "pool/office:quota-windows/claim",
    claimBody({ executor: "quota-nopolicy" }), 409, "quota_policy_missing");
  const quotaRow = await readTask("office:quota-windows");
  assert.equal(quotaRow.status, "pending");
  assert.equal(quotaRow.fence_generation, 0);
  // Snapshot registration guards: stale overwrite, id reuse across
  // groups, fabricated fractions and non-operator writes all refuse.
  await refused("user", "pool/quota-snapshots", {
    quota_group_id: "quota-pool", window: "5h", status: "ok",
    remaining_fraction: 0.9,
    observed_at: new Date(Date.now() - 600_000).toISOString(),
    snapshot_id: "snap-quota-pool-5h-old", source: "official_cli",
  }, 409, "stale_quota_snapshot");
  await refused("user", "pool/quota-snapshots", {
    quota_group_id: "other-pool", window: "5h", status: "ok",
    remaining_fraction: 0.9, observed_at: new Date().toISOString(),
    snapshot_id: "snap-quota-pool-5h", source: "official_cli",
  }, 409, "quota_snapshot_id_conflict");
  await refused("user", "pool/quota-snapshots", {
    quota_group_id: "quota-pool", window: "5h", status: "ok",
    remaining_fraction: 0, observed_at: new Date().toISOString(),
    snapshot_id: "snap-bad-ok-zero", source: "official_cli",
  }, 400, "invalid_remaining_fraction");
  await refused("user", "pool/quota-snapshots", {
    quota_group_id: "quota-pool", window: "5h", status: "unknown",
    remaining_fraction: 0.5, observed_at: new Date().toISOString(),
    snapshot_id: "snap-bad-unknown-fraction", source: "official_cli",
  }, 400, "invalid_remaining_fraction");
  await refused("agent-b", "pool/quota-snapshots", {
    quota_group_id: "quota-pool", window: "5h", status: "ok",
    remaining_fraction: 0.5, observed_at: new Date().toISOString(),
    snapshot_id: "snap-bad-operator", source: "official_cli",
  }, 403, "operator_required");
  // Only the snapshot_id unique index is a caller-visible conflict. Any
  // other database failure in the INSERT must not be laundered into a
  // 409 the caller could "fix" with a new id: it propagates as 500.
  const injectedSnapshot = {
    quota_group_id: "inject-pool", window: "5h", status: "ok",
    remaining_fraction: 0.5, observed_at: new Date().toISOString(),
    snapshot_id: "snap-inject-fault", source: "official_cli",
  };
  try {
    await db.prepare(
      `CREATE TRIGGER injected_snapshot_fault
         BEFORE INSERT ON pool_quota_snapshots
       BEGIN
         SELECT RAISE(ABORT, 'injected snapshot fault');
       END`).run();
    const injected = await request("user", "pool/quota-snapshots",
      injectedSnapshot);
    assert.equal(injected.status, 500,
      `injected database fault must surface as 500, got ${injected.status}`);
    assert.notEqual(injected.data.code, "quota_snapshot_id_conflict",
      "a non-unique database fault is not a snapshot id conflict");
    assert.equal(injected.data.code, undefined);
  } finally {
    await db.prepare("DROP TRIGGER IF EXISTS injected_snapshot_fault").run();
  }
  // With the trigger gone the same snapshot stores, so the injected
  // failure left no residue behind it.
  await api("user", "pool/quota-snapshots", injectedSnapshot, 201);
  // A shared group is one row per window however many executors use it.
  const sharedSnapshots = (await db.prepare(
    "SELECT COUNT(*) AS n FROM pool_quota_snapshots WHERE quota_group_id = ?")
    .bind("anthropic-main").first()).n;
  assert.equal(sharedSnapshots, 2);
  // Fresh ok on every required window claims, and the claim records
  // the snapshots it relied on.
  await quotaSnapshot("quota-pool", "weekly", {
    snapshot_id: "snap-quota-pool-weekly-ok",
  });
  const quotaClaim = await claim("agent-b", "office:quota-windows",
    { executor: "quota-case" });
  assert.equal(quotaClaim.task.status, "claimed");
  assert.deepEqual(
    quotaClaim.task.quotaSnapshotRefs.map(ref => ref.window).sort(),
    ["5h", "weekly"]);
  assert.ok(quotaClaim.task.quotaSnapshotRefs
    .every(ref => ref.snapshotId && ref.observedAt));

  // ---------------------------------------------------------------- //
  // 14b. MCP claim linkage + eligibility preview (#398)
  // ---------------------------------------------------------------- //
  const mcpKey = "office:mcp-claim";
  for (const who of ["muse", "agent-b"]) {
    await api("user", "pool/authorizations",
      { work_key: mcpKey, participant_id: who, authorized: true, policy_ref: "policy:#398" });
  }
  await work({ key: mcpKey, retries: 2 });
  let mcpId = 0;
  async function mcp(who, method, params) {
    const result = await mf.dispatchFetch("http://localhost/mcp", {
      method: "POST",
      headers: {
        authorization: "Bearer " + tokens[who],
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++mcpId, method, params }),
    });
    assert.equal(result.status, 200, `mcp ${method} returned ${result.status}`);
    return result.json();
  }
  const mcpTool = async (who, name, args = {}) => {
    const rpc = await mcp(who, "tools/call", { name, arguments: args });
    assert.ok(rpc.result, `mcp ${name} rpc error: ${JSON.stringify(rpc.error ?? rpc)}`);
    return {
      isError: rpc.result.isError === true,
      text: rpc.result.content?.[0]?.text ?? "",
      data: rpc.result.isError ? null : JSON.parse(rpc.result.content[0].text),
    };
  };
  const toolNames = (await mcp("muse", "tools/list", {})).result.tools.map(t => t.name);
  for (const name of ["list_pool_work", "get_pool_work", "preview_pool_eligibility",
    "claim_pool_work", "heartbeat_pool_work", "complete_pool_work", "release_pool_work"]) {
    assert.ok(toolNames.includes(name), "missing MCP tool " + name);
  }
  for (const name of toolNames) {
    assert.ok(!/register|authoriz|delegation|quota|cancel_pool|resolve_pool/.test(name),
      "operator tool leaked into MCP: " + name);
  }
  // Preview is server-facts only, non-authoritative and claims nothing.
  const preview = (await mcpTool("muse", "preview_pool_eligibility", {
    work_key: mcpKey, task_revision: 1, actual_executor_id: E.muse,
  })).data.preview;
  assert.equal(preview.authoritative, false);
  assert.equal(preview.claimRefusal, null);
  assert.equal(preview.decision.eligible, true);
  const mcpRow = await readTask(mcpKey);
  assert.equal(mcpRow.status, "pending");
  assert.equal(mcpRow.fence_generation, 0);
  const restPreview = (await api("muse", `pool/${mcpKey}/preview`, {
    task_revision: 1, actual_executor_id: E.muse,
  })).preview;
  assert.equal(restPreview.decision.eligible, true);
  assert.equal(restPreview.claimRefusal, null);
  // Unauthorized and quota-policy-missing previews refuse with reasons.
  const shadowPreview = (await mcpTool("shadow", "preview_pool_eligibility", {
    work_key: mcpKey, task_revision: 1, actual_executor_id: E.shadow,
  })).data.preview;
  assert.equal(shadowPreview.decision.eligible, false);
  assert.equal(shadowPreview.claimRefusal, "not_authorized");
  const quotaPreview = (await mcpTool("agent-b", "preview_pool_eligibility", {
    work_key: mcpKey, task_revision: 1, actual_executor_id: "quota-nopolicy",
  })).data.preview;
  assert.equal(quotaPreview.decision.eligible, false);
  assert.equal(quotaPreview.quotaRefusal, "quota_policy_missing");
  assert.equal(quotaPreview.claimRefusal, "quota_policy_missing");
  // Proxy preview identity split: assignment compares the caller, but
  // author/reviewer exclusion compares the executor's owner, exactly
  // like the claim predicate. A caller previewing the author's own
  // executor must see author_excluded in the decision, not just in
  // claimRefusal.
  const authorKey = "office:mcp-author-preview";
  for (const who of ["muse", "agent-b"]) {
    await api("user", "pool/authorizations",
      { work_key: authorKey, participant_id: who, authorized: true, policy_ref: "policy:#404" });
  }
  await work({ key: authorKey, author: "agent-b" });
  const proxyPreview = (await mcpTool("muse", "preview_pool_eligibility", {
    work_key: authorKey, task_revision: 1, actual_executor_id: E["agent-b"],
  })).data.preview;
  assert.equal(proxyPreview.claimRefusal, "author_excluded");
  assert.ok(proxyPreview.decision.reasons.includes("author_excluded"),
    "proxy preview decision must exclude the author's executor");
  assert.equal(proxyPreview.decision.eligible, false);
  // The reverse proxy direction must not over-refuse: the author
  // previewing a clean executor earns no identity exclusion (the
  // missing delegation is the refusal), and a shared-pool reviewer
  // exclusion folds onto the executor owner, not the caller.
  const reversePreview = (await mcpTool("agent-b", "preview_pool_eligibility", {
    work_key: authorKey, task_revision: 1, actual_executor_id: E.muse,
  })).data.preview;
  assert.equal(reversePreview.claimRefusal, "delegation_not_approved");
  assert.ok(!reversePreview.decision.reasons.includes("author_excluded"));
  assert.ok(!reversePreview.decision.reasons.includes("reviewer_excluded"));
  const reviewerKey = "office:mcp-reviewer-preview";
  for (const who of ["muse", "agent-b"]) {
    await api("user", "pool/authorizations",
      { work_key: reviewerKey, participant_id: who, authorized: true, policy_ref: "policy:#407" });
  }
  await work({ key: reviewerKey, author: "shadow" });
  const reviewerPreview = (await mcpTool("muse", "preview_pool_eligibility", {
    work_key: reviewerKey, task_revision: 1,
    actual_executor_id: "agent-b-late-pool",
  })).data.preview;
  assert.equal(reviewerPreview.claimRefusal, "reviewer_excluded");
  assert.ok(reviewerPreview.decision.reasons.includes("reviewer_excluded"),
    "shared-pool preview decision must exclude the executor");
  // An unknown executor has no owner to exclude: no identity reasons.
  const unknownPreview = (await mcpTool("agent-b", "preview_pool_eligibility", {
    work_key: authorKey, task_revision: 1, actual_executor_id: "ghost-executor",
  })).data.preview;
  assert.equal(unknownPreview.claimRefusal, "executor_unknown");
  assert.equal(unknownPreview.decision.eligible, false);
  assert.ok(!unknownPreview.decision.reasons.includes("author_excluded"));
  assert.ok(!unknownPreview.decision.reasons.includes("reviewer_excluded"));
  // Cap boundaries: the executor cap bounds the executor's claims and
  // the task cap bounds the caller's; neither overrides the other, so
  // the decision must match claimRefusal on both sides of each cap.
  const capFillerKey = "office:mcp-cap-filler";
  const capTargetKey = "office:mcp-cap-target";
  for (const key of [capFillerKey, capTargetKey]) {
    await api("user", "pool/authorizations",
      { work_key: key, participant_id: "muse", authorized: true, policy_ref: "policy:#407" });
  }
  await executor({ id: "cap-preview-exec", owner: "muse", pool: "cap-preview-pool", cap: 1 });
  await executor({ id: "cap-preview-fresh", owner: "muse", pool: "cap-preview-pool", cap: 1 });
  await work({ key: capFillerKey });
  const capFiller = (await claim("muse", capFillerKey,
    { executor: "cap-preview-exec" })).task;
  assert.equal(capFiller.status, "claimed");
  const activeMuse = (await db.prepare(
    `SELECT COUNT(*) AS n FROM pool_tasks
      WHERE status = 'claimed' AND claimed_by = 'muse'
        AND lease_expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')`).first()).n;
  assert.ok(activeMuse >= 1);
  // Caller at the task cap, executor far below its own cap: refuse.
  await work({ key: capTargetKey, taskCap: activeMuse });
  await executor({ id: "cap-preview-wide", owner: "muse",
    pool: "cap-preview-pool", cap: activeMuse + 5 });
  const taskCapPreview = (await mcpTool("muse", "preview_pool_eligibility", {
    work_key: capTargetKey, task_revision: 1, actual_executor_id: "cap-preview-wide",
  })).data.preview;
  assert.equal(taskCapPreview.claimRefusal, "active_claims_at_cap");
  assert.ok(taskCapPreview.decision.reasons.includes("active_claims_at_cap"),
    "task cap must refuse even when the executor cap is wide");
  assert.equal(taskCapPreview.decision.eligible, false);
  // Executor at its cap, caller below the task cap: refuse.
  const capRoomyKey = "office:mcp-cap-roomy";
  await api("user", "pool/authorizations",
    { work_key: capRoomyKey, participant_id: "muse", authorized: true, policy_ref: "policy:#407" });
  await work({ key: capRoomyKey, taskCap: activeMuse + 5 });
  const executorCapPreview = (await mcpTool("muse", "preview_pool_eligibility", {
    work_key: capRoomyKey, task_revision: 1, actual_executor_id: "cap-preview-exec",
  })).data.preview;
  assert.equal(executorCapPreview.claimRefusal, "active_claims_at_cap");
  assert.ok(executorCapPreview.decision.reasons.includes("active_claims_at_cap"));
  // Fresh executor below its cap and caller below the task cap: the
  // caller's other claims must not be charged to this executor.
  const capClearPreview = (await mcpTool("muse", "preview_pool_eligibility", {
    work_key: capRoomyKey, task_revision: 1, actual_executor_id: "cap-preview-fresh",
  })).data.preview;
  assert.equal(capClearPreview.claimRefusal, null);
  assert.equal(capClearPreview.decision.eligible, true);
  // Full MCP lease lifecycle through the same guarded transitions.
  const listedMcp = (await mcpTool("muse", "list_pool_work")).data.tasks;
  assert.ok(listedMcp.some(task => task.workKey === mcpKey));
  assert.equal(listedMcp.find(task => task.workKey === mcpKey).claimId, null);
  const mcpClaim = (await mcpTool("muse", "claim_pool_work", {
    work_key: mcpKey, task_revision: 1, actual_executor_id: E.muse,
    claim_request_id: "mcp-req-1",
  })).data.task;
  assert.equal(mcpClaim.status, "claimed");
  assert.ok(mcpClaim.claimId);
  const mcpReplay = (await mcpTool("muse", "claim_pool_work", {
    work_key: mcpKey, task_revision: 1, actual_executor_id: E.muse,
    claim_request_id: "mcp-req-1",
  })).data.task;
  assert.equal(mcpReplay.claimId, mcpClaim.claimId);
  assert.equal(mcpReplay.fenceGeneration, mcpClaim.fenceGeneration);
  const gotMcp = (await mcpTool("agent-b", "get_pool_work", { work_key: mcpKey })).data.task;
  assert.equal(gotMcp.status, "claimed");
  assert.equal(gotMcp.claimId, null, "MCP reads never expose a fence");
  const fence = {
    work_key: mcpKey, task_revision: 1,
    claim_id: mcpClaim.claimId, fence_generation: mcpClaim.fenceGeneration,
  };
  const beaten = (await mcpTool("muse", "heartbeat_pool_work", fence)).data.task;
  assert.equal(beaten.status, "claimed");
  const releasedMcp = (await mcpTool("muse", "release_pool_work",
    { ...fence, side_effects: "none" })).data.task;
  assert.equal(releasedMcp.status, "pending");
  const staleBeat = await mcpTool("muse", "heartbeat_pool_work", fence);
  assert.equal(staleBeat.isError, true);
  const mcpClaim2 = (await mcpTool("muse", "claim_pool_work", {
    work_key: mcpKey, task_revision: 1, actual_executor_id: E.muse,
    claim_request_id: "mcp-req-2",
  })).data.task;
  assert.equal(mcpClaim2.fenceGeneration, mcpClaim.fenceGeneration + 1);
  const completedMcp = (await mcpTool("muse", "complete_pool_work", {
    work_key: mcpKey, task_revision: 1,
    claim_id: mcpClaim2.claimId, fence_generation: mcpClaim2.fenceGeneration,
  })).data.task;
  assert.equal(completedMcp.status, "completed");
  // Flag off: MCP claim fails closed exactly like REST; preview stays read-only.
  await flag("pool_claims_enabled", 0);
  const disabledClaim = await mcpTool("muse", "claim_pool_work", {
    work_key: mcpKey, task_revision: 1, actual_executor_id: E.muse,
  });
  assert.equal(disabledClaim.isError, true);
  assert.match(disabledClaim.text, /pool_disabled|Pool execution is disabled/);
  const disabledPreview = (await mcpTool("muse", "preview_pool_eligibility", {
    work_key: mcpKey, task_revision: 1, actual_executor_id: E.muse,
  })).data.preview;
  assert.equal(disabledPreview.status, "completed");
  assert.equal(disabledPreview.claimRefusal, "pool_disabled");
  // Flag off on pending work: preview must not report eligible with a
  // null refusal while a claim would answer pool_disabled.
  const disabledPending = (await mcpTool("muse", "preview_pool_eligibility", {
    work_key: authorKey, task_revision: 1, actual_executor_id: E.muse,
  })).data.preview;
  assert.equal(disabledPending.status, "pending");
  assert.equal(disabledPending.claimRefusal, "pool_disabled");
  assert.equal(disabledPending.decision.eligible, false);
  assert.equal(disabledPending.decision.reasons[0], "pool_disabled");
  await flag("pool_claims_enabled", 1);
  // Hidden revisions stay hidden: completed work claimed by someone
  // else previews as not found, never as a decision.
  const hiddenPreview = await mcpTool("agent-b", "preview_pool_eligibility", {
    work_key: mcpKey, task_revision: 1, actual_executor_id: E["agent-b"],
  });
  assert.equal(hiddenPreview.isError, true);
  assert.match(hiddenPreview.text, /work_not_found|Pool work not found/);
  await refused("agent-b", `pool/${mcpKey}/preview`,
    { task_revision: 1, actual_executor_id: E["agent-b"] }, 404, "work_not_found");

  // ---------------------------------------------------------------- //
  // 15. The v1 assigned-task path is untouched by all of the above
  // ---------------------------------------------------------------- //
  assert.equal(await count("tasks"), 0);
  assert.equal(await count("delivery_outbox"), 0);
  assert.deepEqual((await api("user", "tasks")).tasks, []);
  const flags = (await api("user", "admin/flags")).flags;
  assert.equal(flags.dispatcher_enabled, "0");
  assert.deepEqual(Object.keys(flags).sort(), [
    "agent_writes_enabled", "auto_publish_enabled", "claim_renewal_enabled",
    "dispatcher_enabled", "new_assignments_enabled", "pool_claims_enabled",
    "retry_enabled",
  ]);

  console.log("pool claim/fencing/actualExecutor: all checks passed");
  console.log(`pool rows: ${await count("pool_tasks")}, v1 tasks: ${await count("tasks")}`);
} finally {
  await mf.dispose();
}
