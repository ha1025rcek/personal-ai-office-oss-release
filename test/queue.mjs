// Local integration tests. Run from the repository root with node test/queue.mjs.
// Use Wrangler's pinned workerd simulator and bundler. No persisted D1 or real credentials.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { unstable_splitSqlQuery } from "wrangler";
import { testBrowserSession } from "./browser-session.mjs";
import { manifest, receipt } from "./os-fixtures.mjs";

const requireWrangler = createRequire(import.meta.resolve("wrangler"));
const { build } = requireWrangler("esbuild");
const { Miniflare, convertV4MiniflareOptions } = requireWrangler("miniflare");
const { outputFiles } = await build({
  entryPoints: ["src/index.ts"], bundle: true, write: false, format: "esm",
  target: "es2022", external: ["node:*", "cloudflare:*"], conditions: ["workerd", "worker"],
});
const mf = new Miniflare(convertV4MiniflareOptions({
  script: outputFiles[0].text, modules: true, compatibilityDate: "2026-12-01",
  compatibilityFlags: ["nodejs_compat"], d1Databases: ["DB"],
  outboundService: () => new Response(null, { status: 403 }),
}));
const client = new Client({ name: "local-queue-test", version: "1.0" });
const seed = spawnSync(process.execPath, ["scripts/seed.mjs"], { encoding: "utf8" });
assert.equal(seed.status, 0);
const tokens = Object.fromEntries(seed.stderr.trim().split("\n").map(line => line.split("\t")));
const headers = who => who ? { authorization: "Bearer " + tokens[who] } : {};

async function request(who, path, body) {
  const result = await mf.dispatchFetch("http://localhost/api/" + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { ...headers(who), "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: result.status, data: await result.json() };
}

async function api(who, path, body, expected = 200) {
  const { status, data } = await request(who, path, body);
  assert.equal(status, expected, who + " " + path + " returned " + status + " " + (data.error ?? ""));
  return data;
}

async function tool(name, args = {}, denied = false) {
  const result = await client.callTool({ name, arguments: args });
  assert.equal(!!result.isError, denied, name + " " + (result.isError ? result.content[0].text : ""));
  if (!denied) return JSON.parse(result.content[0].text);
}

const flag = (key, value) => api("user", "admin/flags", { key, value });
const mapping = { participant_id: "muse", agent_id: "agent-helper-01", registry_revision: 1 };
const revision = { task_revision: 1 };
const decisionPath = p => "approvals/" + p.manifest.approval_ref + "/decision";
const taskPath = (p, action) => "tasks/" + p.manifest.task_id + (action ? "/" + action : "");
const claim = (p, lease_seconds = 300) =>
  api("muse", taskPath(p, "claim"), { task_revision: p.manifest.revision, lease_seconds });
const fence = task => ({ task_revision: task.taskRevision, claim_id: task.claimId });
const completion = (p, task) => ({
  ...fence(task), receipt_ref: "receipt-" + task.claimId, receipt: receipt(p.manifest),
});

async function propose(task_id, { overrides, retries = 0, mcp = false } = {}) {
  const request = {
    kind: "task", title: task_id, body: "Review synthetic manifest",
    payload: {
      manifest: manifest({ task_id, ...overrides }),
      max_retries: retries, manifest_ref: "manifest-" + task_id,
    },
  };
  const { approval } = mcp
    ? await tool("request_approval", request)
    : await api("muse", "approvals", request, 201);
  assert.equal(approval.status, "pending");
  assert.equal(approval.payload.manifest.approval_ref, approval.id);
  return approval.payload;
}

async function authorize(id, options) {
  const proposal = await propose(id, options);
  await api("user", decisionPath(proposal), { decision: "approve" });
  return proposal;
}

async function assign(id, options) {
  const proposal = await authorize(id, options);
  const { task } = await api("user", "tasks", proposal, 201);
  assert.equal(task.status, "pending");
  return proposal;
}

// Advance beyond a server deadline without assuming an exact request latency.
async function expire(...timestamps) {
  const end = Math.max(...timestamps.map(t => Date.parse(t)));
  assert(Number.isFinite(end) && end - Date.now() < 10_000, "deadline not bounded");
  await sleep(Math.max(0, end - Date.now() + 50));
}

try {
  const db = await mf.getD1Database("DB");
  for (const source of [readFileSync("schema.sql", "utf8"), seed.stdout]) {
    await db.batch(unstable_splitSqlQuery(source).map(sql => db.prepare(sql)));
  }
  await testBrowserSession(mf, db, headers);
  await client.connect(new StreamableHTTPClientTransport(new URL("http://localhost/mcp"), {
    requestInit: { headers: headers("muse") },
    fetch: (url, init) => mf.dispatchFetch(String(url), init),
  }));
  const { tools } = await client.listTools();
  for (const name of ["list_tasks", "get_task", "claim_task", "renew_task", "complete_task", "request_approval"]) {
    assert(tools.some(t => t.name === name), "Missing MCP tool " + name);
  }
  await api(null, "tasks", undefined, 401);
  await api("muse", "admin/mappings", mapping, 403);
  await api("muse", "admin/stop", {}, 403);
  await api("muse", "admin/flags", { key: "retry_enabled", value: 1 }, 403);
  await api("user", "tasks", { manifest: manifest(), manifest_ref: "external", max_retries: 0 }, 403);
  const unmapped = await propose("unmapped");
  await api("user", decisionPath(unmapped), { decision: "approve" }, 409);
  await api("user", "admin/mappings", mapping);
  await api("user", "admin/mappings", { ...mapping, participant_id: "duet" }, 409);
  const mismatch = await propose("wrong-registry", { overrides: { registry_revision: 2 } });
  await api("user", decisionPath(mismatch), { decision: "approve" }, 409);


  const denied = await propose("denied");
  await api("user", "tasks", denied, 403);
  await api("muse", decisionPath(denied), { decision: "approve" }, 403);
  await api("user", decisionPath(denied), { decision: "reject" });
  await api("user", decisionPath(denied), { decision: "approve" }, 409);
  await api("user", "tasks", denied, 403);

  const proposal = await propose("race", { mcp: true });
  const decisions = await Promise.all([1, 2].map(() =>
    request("user", decisionPath(proposal), { decision: "approve" })));
  assert.deepEqual(decisions.map(d => d.status).sort(), [200, 409]);
  await api("muse", "tasks", proposal, 403);
  for (const change of [
    { max_retries: 1 },
    { manifest_ref: "other-location" },
    { manifest: { ...proposal.manifest, objective: "Different instruction" } },
  ]) await api("user", "tasks", { ...proposal, ...change }, 403);

  const unassigned = "approvals?status=approved&unassigned=1";
  await api("muse", unassigned, undefined, 403);
  assert.deepEqual((await api("user", unassigned)).approvals.map(a => a.payload), [proposal]);
  const creates = await Promise.all([1, 2].map(() => request("user", "tasks", proposal)));
  assert.deepEqual((await api("user", unassigned)).approvals, []);
  // Idempotent assignment (#18): a duplicate create returns the same
  // task as success instead of a generic failure.
  assert.deepEqual(creates.map(c => c.status).sort(), [201, 201]);
  assert.equal(creates[0].data.task.taskId, creates[1].data.task.taskId);
  assert.equal((await api("duet", "tasks")).tasks.length, 0);
  await api("duet", "tasks/race", undefined, 404);
  await api("duet", "tasks/race/claim", revision, 404);
  assert.equal((await tool("list_tasks")).tasks.length, 1);
  const session = await api("muse", "task-session", {}, 201);
  assert.equal(session.expires_in, 900);
  assert(session.token);
  tokens.scoped = session.token;
  assert.equal((await api("scoped", "tasks")).tasks.length, 1);
  await api("scoped", "me", undefined, 401);
  await api("scoped", "task-session", {}, 401);
  await api("scoped", "tasks/race/cancel", revision, 401);
  const blocked = await mf.dispatchFetch("http://localhost/mcp", {
    method: "POST", headers: headers("scoped"), body: "{}",
  });
  assert.equal(blocked.status, 401);
  await blocked.text();
  const revoked = await mf.dispatchFetch("http://localhost/api/task-session", {
    method: "DELETE", headers: headers("muse"),
  });
  assert(revoked.ok);
  await revoked.text();
  await api("scoped", "tasks", undefined, 401);
  tokens.scoped = (await api("muse", "task-session", {}, 201)).token;
  await db.exec("UPDATE task_sessions SET expires_at = datetime('now','-1 minute')");
  await api("scoped", "tasks", undefined, 401);
  console.log("ok  Scoped REST session, revocation and expiry");

  const args = { task_id: "race", ...revision };
  assert.equal((await tool("get_task", args)).task.status, "pending");
  console.log("ok  Authenticated decisions, exact approval scope and assignment visibility");

  await flag("new_assignments_enabled", 0);
  await api("muse", "tasks/race/claim", revision, 503);
  await tool("claim_task", args, true);
  await flag("new_assignments_enabled", 1);

  const attempts = await Promise.all(Array.from({ length: 6 }, () =>
    request("muse", "tasks/race/claim", revision)));
  assert.deepEqual(attempts.map(a => a.status).sort(), [200, 409, 409, 409, 409, 409]);
  const holder = attempts.find(a => a.status === 200).data.task;
  assert(holder.claimId);
  assert.equal((await api("muse", "tasks/race")).task.claimId, null);
  assert.equal((await tool("list_tasks")).tasks[0].claimId, null);
  await tool("renew_task", { ...args, ...fence(holder), lease_seconds: 60 });
  await api("muse", "tasks/race/complete", fence(holder), 400);
  const valid = completion(proposal, holder);
  await api("muse", "tasks/race/complete", { ...fence(holder), receipt_ref: valid.receipt_ref }, 400);
  await api("user", "tasks/race/proposals?task_revision=1", undefined, 409);
  await api("muse", "tasks/race/complete", { ...valid, receipt_ref: "" }, 400);
  await api("muse", "tasks/race/complete", {
    ...valid, receipt: { ...valid.receipt, agent_id: "agent-duet-01" },
  }, 400);
  await tool("complete_task", { ...args, ...valid, claim_id: crypto.randomUUID() }, true);
  const done = await tool("complete_task", { ...args, ...valid });
  assert.equal(done.task.status, "completed");
  await api("muse", "tasks/race/complete", valid, 409);
  await api("user", "tasks/race/publish", revision, 503);
  await flag("auto_publish_enabled", 1);
  await api("muse", "tasks/race/publish", revision, 403);
  console.log("ok  Single claim winner, MCP renew/complete, fencing, Receipt and publication gates");

  const cancel = await assign("cancel");
  const current = (await tool("claim_task", { task_id: "cancel", ...revision })).task;
  const next = await authorize("cancel", { overrides: { revision: 2 } });
  await api("user", "tasks", next, 409);
  await api("muse", "tasks/cancel/cancel", revision, 403);
  await api("user", "tasks/cancel/cancel", revision);
  await api("user", "tasks", next, 201);
  await api("muse", "tasks/cancel/complete", completion(cancel, current), 409);
  assert.equal((await api("muse", "tasks/cancel")).task.taskRevision, 2);
  assert.equal((await claim(next)).task.taskRevision, 2);

  const retry = await assign("retry", { retries: 1 });
  const first = (await claim(retry, 1)).task;
  const effects = await assign("effect", {
    retries: 1,
    overrides: { authorized_actions: [{ action: "create_new", target_ref: "sample-output" }] },
  });
  const sideEffect = (await claim(effects, 1)).task;
  assert.equal(sideEffect.sideEffects, true);
  await expire(first.leaseExpiresAt, sideEffect.leaseExpiresAt);
  await api("muse", "tasks/effect/claim", revision, 409);
  await api("muse", "tasks/retry/renew", fence(first), 409);
  await api("muse", "tasks/retry/complete", completion(retry, first), 409);
  await flag("retry_enabled", 0);
  await api("muse", "tasks/retry/claim", revision, 503);
  await flag("retry_enabled", 1);
  const second = (await claim(retry, 1)).task;
  assert.equal(second.retryCount, 1);
  assert.notEqual(first.claimId, second.claimId);
  await api("muse", "tasks/retry/complete", completion(retry, first), 409);
  await expire(second.leaseExpiresAt);
  await api("muse", "tasks/retry/claim", revision, 409);

  const short = await assign("expires", { overrides: { expires_at: new Date(Date.now() + 2500).toISOString() } });
  const timed = (await claim(short)).task;
  assert(Date.parse(timed.leaseExpiresAt) <= Date.parse(short.manifest.expires_at));
  await expire(short.manifest.expires_at);
  await api("muse", "tasks/expires/claim", revision, 409);
  await api("muse", "tasks/expires/renew", fence(timed), 409);
  console.log("ok  Revision sequencing, cancellation, stale leases, retry cap and manifest deadline");

  // #18: expired approvals leave the actionable queue, claim replay
  // recovers a lost fence, and expired leases reach explicit states.
  const stale = await authorize("stale-approval", {
    overrides: { expires_at: new Date(Date.now() + 2500).toISOString() },
  });
  await expire(stale.manifest.expires_at);
  assert.deepEqual((await api("user", unassigned)).approvals, []);
  const staleListed = (await api("user", "approvals?status=approved")).approvals
    .find(a => a.id === stale.manifest.approval_ref);
  assert.equal(staleListed.assignmentState, "expired");
  const staleAssign = await request("user", "tasks", stale);
  assert.equal(staleAssign.status, 409);
  assert.match(staleAssign.data.error, /expired/);
  assert.equal(staleAssign.data.code, "manifest_expired");

  const oneAction = await propose("one-action");
  const decided = await api("user", decisionPath(oneAction), { decision: "approve", assign: true });
  assert.equal(decided.task.taskId, "one-action");
  assert.equal(decided.task.status, "pending");
  assert.equal(decided.approval.assignmentState, "assigned");
  const decidedAgain = await api("user", decisionPath(oneAction), { decision: "approve", assign: true });
  assert.equal(decidedAgain.task.taskId, "one-action");

  const replay = await assign("claim-replay");
  const replayKey = "claim-test-" + crypto.randomUUID();
  const firstClaim = (await api("muse", taskPath(replay, "claim"),
    { task_revision: 1, lease_seconds: 300, claim_request_id: replayKey })).task;
  const replayed = (await api("muse", taskPath(replay, "claim"),
    { task_revision: 1, lease_seconds: 300, claim_request_id: replayKey })).task;
  assert.equal(replayed.claimId, firstClaim.claimId);
  assert.equal(replayed.retryCount, firstClaim.retryCount);
  await api("muse", taskPath(replay, "claim"),
    { task_revision: 1, lease_seconds: 300, claim_request_id: "claim-test-other" }, 409);
  assert.equal((await api("muse", taskPath(replay))).task.claimId, null);

  const stalled = await assign("stalled");
  const stalledClaim = (await claim(stalled, 1)).task;
  await expire(stalledClaim.leaseExpiresAt);
  const stalledView = (await api("muse", taskPath(stalled))).task;
  assert.equal(stalledView.status, "blocked");
  assert.equal(stalledView.terminalReason, "lease_expired_retries_exhausted");
  await api("muse", taskPath(stalled, "claim"), revision, 409);

  const recoverable = await assign("recoverable", { retries: 1 });
  const recoverableClaim = (await claim(recoverable, 1)).task;
  await expire(recoverableClaim.leaseExpiresAt);
  // Reads terminalize only; recovery to pending happens at claim time
  // after the retry flag check, counting the lost attempt.
  const reclaimed = (await claim(recoverable, 300)).task;
  assert.equal(reclaimed.status, "claimed");
  assert.equal(reclaimed.retryCount, 1);
  assert.notEqual(reclaimed.claimId, recoverableClaim.claimId);
  console.log("ok  Expired approval separation, one-action assign, claim replay and lease terminal/recovery states");

  // Specific machine-readable reasons (#18): decisions, claims and
  // receipts name their blocker instead of one generic failure.
  const stalePending = await propose("stale-pending", {
    overrides: { expires_at: new Date(Date.now() + 2500).toISOString() },
  });
  await expire(stalePending.manifest.expires_at);
  const staleDecision = await request("user", decisionPath(stalePending), { decision: "approve" });
  assert.equal(staleDecision.status, 409);
  assert.equal(staleDecision.data.code, "manifest_expired");
  await api("user", decisionPath(stalePending), { decision: "reject" });
  const busyClaim = await request("muse", taskPath(replay, "claim"), revision);
  assert.equal(busyClaim.status, 409);
  assert.equal(busyClaim.data.code, "already_claimed");
  const staleFence = await request("muse", taskPath(replay, "complete"), {
    ...fence(firstClaim), claim_id: crypto.randomUUID(),
    receipt_ref: "receipt-stale", receipt: receipt(replay.manifest),
  });
  assert.equal(staleFence.status, 409);
  assert.equal(staleFence.data.code, "stale_claim_fence");
  const terminalClaim = await request("muse", taskPath(stalled, "claim"), revision);
  assert.equal(terminalClaim.status, 409);
  assert.equal(terminalClaim.data.code, "task_terminal");
  console.log("ok  Specific reason codes for decisions, claims and receipts");

  const live = await assign("live");
  const liveClaim = (await claim(live)).task;
  const pending = await assign("waiting");
  const heldBack = await authorize("held-back");
  const interrupted = await assign("interrupt");

  // Either claim or stop can linearize first. After both return, no lease can survive.
  const [claimRace] = await Promise.all([
    request("muse", taskPath(interrupted, "claim"), revision),
    api("user", "admin/stop", {}),
  ]);
  assert([200, 409, 503].includes(claimRace.status));
  const stopped = (await api("user", "admin/flags")).flags;
  // Six v1 flags plus the Task Pool step 3 execution gate (0035).
  assert.equal(Object.keys(stopped).length, 7);
  assert(Object.values(stopped).every(value => value === "0"));
  await api("user", "tasks", heldBack, 503);
  await api("muse", taskPath(pending, "claim"), revision, 503);
  await api("muse", taskPath(live, "renew"), fence(liveClaim), 503);
  await api("user", "tasks/race/publish", revision, 503);
  await api("muse", "rooms/lobby/messages", { text: "blocked" }, 503);

  for (const key of Object.keys(stopped)) await flag(key, 1);
  await api("muse", taskPath(live, "renew"), fence(liveClaim), 409);
  if (claimRace.status === 200) {
    await api("muse", taskPath(interrupted, "renew"), fence(claimRace.data.task), 409);
  }
  const publications = await Promise.all([1, 2].map(() =>
    request("user", "tasks/race/publish", revision)));
  assert.deepEqual(publications.map(p => p.status).sort(), [200, 409]);
  assert((await api("user", "tasks/race")).task.publishedAt);
  const exportPath = "tasks/race/proposals?task_revision=1";
  await api("muse", exportPath, undefined, 403);
  const { proposals } = await api("user", exportPath);
  assert.equal(proposals.approval_required, true);
  assert.equal(proposals.memory, null); // L0 cannot generate an L1 memory change.
  assert(proposals.skill && proposals.eval && proposals.learning);
  assert(!JSON.stringify(proposals).includes(proposal.manifest.objective));
  console.log("ok  Concurrent stop, stale leases after restart, one-shot publication");

  // Inject a real D1 lookup failure, then recover the table without restarting the worker.
  await db.exec("ALTER TABLE system_flags RENAME TO offline_flags");
  await api("user", "tasks", heldBack, 503);
  await api("muse", taskPath(pending, "claim"), revision, 503);
  await api("muse", "rooms/lobby/messages", { text: "unavailable" }, 503);
  await db.exec("ALTER TABLE offline_flags RENAME TO system_flags");
  await db.exec("DELETE FROM system_flags WHERE key = 'new_assignments_enabled'");
  await api("user", "tasks", heldBack, 503);
  await flag("new_assignments_enabled", 1);
  await api("user", "tasks", heldBack, 201);
  const recovered = (await claim(pending)).task;
  assert.equal(recovered.status, "claimed");

  const oldGrant = await authorize("previous-grant");
  const oldRequest = await propose("previous-request");
  tokens.scoped = (await api("muse", "task-session", {}, 201)).token;
  await api("scoped", taskPath(pending));
  await api("user", "admin/mappings", { participant_id: "muse", agent_id: null });
  await api("muse", taskPath(pending), undefined, 404);
  // Revoked-mapping approvals leave the actionable queue with a
  // specific state instead of failing later with a generic error (#18).
  assert.deepEqual((await api("user", unassigned)).approvals
    .filter(a => a.id === oldGrant.manifest.approval_ref), []);
  const orphaned = (await api("user", "approvals?status=approved")).approvals
    .find(a => a.id === oldGrant.manifest.approval_ref);
  assert.equal(orphaned.assignmentState, "mapping_unavailable");
  const orphanDecision = await request("user", decisionPath(oldRequest), { decision: "approve" });
  assert.equal(orphanDecision.status, 409);
  assert.equal(orphanDecision.data.code, "mapping_unavailable");
  await api("user", "admin/mappings", mapping);
  const orphanAssign = await request("user", "tasks", oldGrant);
  assert.equal(orphanAssign.status, 409);
  assert.equal(orphanAssign.data.code, "mapping_unavailable");
  await api("scoped", taskPath(pending), undefined, 401);
  const orphanDecision2 = await request("user", decisionPath(oldRequest), { decision: "approve" });
  assert.equal(orphanDecision2.status, 409);
  assert.equal(orphanDecision2.data.code, "mapping_unavailable");
  await tool("get_task", { task_id: pending.manifest.task_id, ...revision }, true);
  assert.equal((await tool("list_tasks")).tasks.length, 0);
  console.log("ok  D1 failure, missing flag, recovery and mapping revocation");
  const message = { text: "Synthetic test message", client_msg_id: "retention-test" };
  const { sent } = await api("muse", "rooms/lobby/messages", message, 201);
  await db.prepare("UPDATE messages SET created_at = datetime('now','-2 days') WHERE id = ?").bind(sent.id).run();
  // Simulate a former KV binding. Metadata must disappear even during an outage,
  // with a durable cleanup request for when the binding is restored.
  await db.prepare(`INSERT INTO attachments
    (id, room_id, uploader_id, message_id, name, content_type, size)
    VALUES ('synthetic', 'lobby', 'muse', ?, 'sample.txt', 'text/plain', 1)`).bind(sent.id).run();
  const purge = { room_id: "lobby", before: new Date().toISOString(), confirm: "PURGE:lobby" };
  await api("muse", "admin/retention", purge, 403);
  await api("user", "admin/retention", { ...purge, confirm: "wrong" }, 400);
  const purged = await api("user", "admin/retention", purge);
  assert.equal(purged.redacted, 1);
  assert.equal(purged.pending_files, 1);
  assert.equal(await db.prepare("SELECT id FROM attachments WHERE id='synthetic'").first(), null);
  assert(await db.prepare("SELECT id FROM pending_file_deletes WHERE id='synthetic'").first());
  const redacted = await db.prepare("SELECT * FROM messages WHERE id = ?").bind(sent.id).first();
  assert.equal(redacted.body, "[deleted]");
  assert.equal(redacted.client_msg_hash, null);
  await api("muse", "rooms/lobby/messages", message, 409);
  assert.equal((await api("user", "admin/retention", purge)).redacted, 0);
  console.log("ok  Admin-only retention and safe re-run");
  // Use a real child process and HTTP socket. No injected fetch, live connector
  // or operator credential. Give the CLI only the short-lived task bearer.
  const load = name => JSON.parse(readFileSync("docs/ops/" + name + "-synthetic.json", "utf8"));
  const sample = load("manifest");
  const sampleTask = await assign(sample.task_id, { overrides: {
    ...sample, status: "ready", created_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + 600_000).toISOString(),
  } });
  const origin = (await mf.ready).origin;
  const { token } = await api("muse", "task-session", {}, 201);
  async function cli(action, input, deniedStatus) {
    const { execFile } = await import("node:child_process");
    return new Promise((resolve, reject) => {
      const child = execFile(process.execPath, ["client/muse-room.mjs", "task", action], {
        env: { DUET_ROOM_URL: origin, DUET_ROOM_TOKEN: token }, timeout: 10000,
      }, (error, stdout, stderr) => {
        try {
          assert(!stdout.includes(token) && !stderr.includes(token), "CLI leaked its credential");
          if (deniedStatus) {
            assert.equal(error?.code, 1);
            assert.equal(stdout, "");
            assert(stderr.startsWith("muse-room: " + deniedStatus + " "), "Unexpected CLI failure");
            resolve();
          } else {
            assert.ifError(error);
            resolve(JSON.parse(stdout));
          }
        } catch (failure) { reject(failure); }
      });
      child.stdin.end(JSON.stringify(input));
    });
  }
  const key = { task_id: sample.task_id, task_revision: sample.revision };
  assert((await cli("list")).tasks.some(t => t.taskId === key.task_id));
  assert.equal((await cli("get", key)).task.assignedAgentId, "agent-helper-01");
  const winner = (await cli("claim", key)).task;
  assert.equal(winner.claimedBy, "muse");
  const active = { ...key, claim_id: winner.claimId };
  await cli("claim", key, 409);
  assert.equal((await cli("renew", active)).task.claimId, winner.claimId);
  const report = { ...active, receipt_ref: "synthetic-report",
    receipt: { ...load("receipt"), created_at: new Date().toISOString() } };
  await cli("complete", { ...report, receipt: { ...report.receipt, agent_id: "muse" } }, 400);
  assert.equal((await cli("complete", report)).task.status, "ready_for_review");
  await cli("complete", report, 409);
  assert.equal((await api("user", taskPath(sampleTask))).task.receipt.agent_id, "agent-helper-01");
  console.log("ok  Muse CLI synthetic lifecycle over local HTTP with r5 and scoped Bearer");
  // Regression: enrichMessages must not bind one parameter per message.
  // D1 caps bound parameters per query (100), so a sync page with more
  // messages than that used to fail with a 500 once the room grew past
  // 100 messages. Seed past the cap and read a full page back.
  const bulkSeed = [];
  for (let i = 0; i < 120; i++) {
    bulkSeed.push(db.prepare(
      "INSERT INTO messages (room_id, author_id, body) VALUES ('lobby', 'muse', ?)",
    ).bind("bulk history " + i));
  }
  await db.batch(bulkSeed);
  const bulk = await api("user", "rooms/lobby/sync?since=0&limit=200");
  assert(bulk.messages.length > 100, "sync page should exceed the old bind cap");
  assert(bulk.messages.some(m => m.body === "bulk history 119"));
  assert(bulk.messages.every(m => Array.isArray(m.reactions) && Array.isArray(m.mentions)));
  console.log("ok  Sync enrichment survives pages larger than the D1 bind cap");
  console.log("Queue integration PASSED");
} finally {
  await client.close();
  await mf.dispose();
}
