#!/usr/bin/env node
/**
 * Supplemental dev tests for phase-3 server improvements (local only).
 * Throwaway local D1 + fixed dev seed tokens (parsed from seed stderr,
 * never printed). Run: node dev-test.mjs
 */
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createHash } from "node:crypto";
import { manifest, receipt } from "./test/os-fixtures.mjs";

const PORT = 8891;
const BASE = `http://127.0.0.1:${PORT}`;
const stateDir = mkdtempSync(join(tmpdir(), "office-dev-test-"));
const env = { ...process.env, CI: "true", WRANGLER_SEND_METRICS: "false" };
for (const k of Object.keys(env)) if (/proxy/i.test(k)) delete env[k];
const CFG = ["--config", "wrangler.test.jsonc"];

const wrangler = (args) =>
  execFileSync("npx", ["wrangler", ...args, ...CFG], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env,
  });

wrangler(["d1", "execute", "duet-room", "--local",
  `--persist-to=${stateDir}`, "--file=schema.sql"]);
const seed = spawn("node", ["scripts/seed.mjs", "--fixed"], {
  stdio: ["ignore", "pipe", "pipe"],
});
let seedSql = "", seedErr = "";
seed.stdout.on("data", (d) => (seedSql += d));
seed.stderr.on("data", (d) => (seedErr += d));
await new Promise((r) => seed.on("close", r));
const TOKENS = {};
for (const line of seedErr.split("\n")) {
  const [id, token] = line.split("\t");
  if (id && token) TOKENS[id.trim()] = token.trim();
}
const seedFile = join(stateDir, "seed.sql");
writeFileSync(seedFile, seedSql);
wrangler(["d1", "execute", "duet-room", "--local",
  `--persist-to=${stateDir}`, `--file=${seedFile}`]);

let server;
function startServer() {
  server = spawn("npx", ["wrangler", "dev", "--port", String(PORT),
    `--persist-to=${stateDir}`, ...CFG,
    "--var", "MESSAGE_RATE_LIMIT_PER_MINUTE:100"],
    { stdio: ["ignore", "pipe", "pipe"], env, detached: true });
  server.stdout.on("data", () => {});
  server.stderr.on("data", () => {});
}
function stopServer() {
  try { process.kill(-server.pid, "SIGKILL"); } catch {}
}
async function waitHealth() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${BASE}/health`);
      if (r.ok) return r;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("server did not start");
}
async function api(token, method, path, body) {
  const r = await fetch(BASE + path, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      "content-type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: r.status, json, headers: r.headers };
}

let pass = 0, fail = 0;
function check(name, cond, extra = "") {
  if (cond) { pass++; console.log(`  ok  ${name}`); }
  else { fail++; console.log(`FAIL  ${name} ${extra}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

startServer();
try {
  const health = await waitHealth();
  check("security headers on /health",
    (health.headers.get("content-security-policy") || "").includes("default-src 'none'") &&
    health.headers.get("x-content-type-options") === "nosniff" &&
    health.headers.get("referrer-policy") === "no-referrer");
  for (let i = 0; ; i++) {
    const probe = await api(TOKENS.user, "GET", "/api/rooms");
    if (probe.status === 200) break;
    if (i > 30) throw new Error("API not ready");
    await sleep(500);
  }

  const page = await fetch(BASE + "/");
  const html = await page.text();
  const policy = page.headers.get("content-security-policy") ?? "";
  const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)];
  const allowed = policy.split(";").find(rule => rule.trim().startsWith("script-src ")) ?? "";
  check("web UI scripts require exact CSP hashes", page.ok && scripts.length > 0 &&
    !policy.includes("'unsafe-inline'") && !policy.includes("'unsafe-eval'") &&
    scripts.every(([, code]) => allowed.includes("'sha256-" +
      createHash("sha256").update(code).digest("base64") + "'")));

  // --- idempotency ---
  const m1 = await api(TOKENS.muse, "POST", "/api/rooms/lobby/messages",
    { text: "idem test", client_msg_id: "k1" });
  const m2 = await api(TOKENS.muse, "POST", "/api/rooms/lobby/messages",
    { text: "idem test", client_msg_id: "k1" });
  check("idempotent resend returns same id + duplicate",
    m1.status === 201 && m2.status === 200 &&
    m1.json.sent.id === m2.json.sent.id && m2.json.sent.duplicate === true,
    `${m1.status}/${m2.status}`);
  const m3 = await api(TOKENS.muse, "POST", "/api/rooms/lobby/messages",
    { text: "different body", client_msg_id: "k1" });
  check("same key different body -> 409", m3.status === 409, `${m3.status}`);

  // Synthetic administrator decisions authorize each exact scope.
  const mapped = await api(TOKENS.user, "POST", "/api/admin/mappings", {
    participant_id: "muse", agent_id: "agent-helper-01", registry_revision: 1,
  });
  check("admin authorizes mapping", mapped.status === 200);
  async function authorize(task_id, max_retries = 0, overrides = {}) {
    const proposed = await api(TOKENS.muse, "POST", "/api/approvals", {
      kind: "task", title: task_id, body: "Synthetic test",
      payload: { manifest: manifest({ task_id, ...overrides }),
        manifest_ref: "ref-" + task_id, max_retries },
    });
    if (proposed.status !== 201) throw new Error("Proposal rejected: " + proposed.status);
    const { id, payload } = proposed.json.approval;
    const decision = await api(TOKENS.user, "POST", "/api/approvals/" + id + "/decision",
      { decision: "approve" });
    check("authorize " + task_id, decision.status === 200);
    return payload;
  }

  // --- task create/claim/complete ---
  const first = await authorize("T-1");
  const t1 = await api(TOKENS.user, "POST", "/api/tasks", first);
  check("admin creates task", t1.status === 201, String(t1.status));
  const t1dup = await api(TOKENS.user, "POST", "/api/tasks", first);
  check("duplicate task revision -> idempotent success (#18)",
    t1dup.status === 201 && t1dup.json.task.taskId === t1.json.task.taskId);
  const t1agent = await api(TOKENS.muse, "POST", "/api/tasks", {
    task_id: "T-x", task_revision: 1, assigned_agent_id: "muse",
  });
  check("non-admin create -> 403", t1agent.status === 403);

  const [c1, c2] = await Promise.all([
    api(TOKENS.muse, "POST", "/api/tasks/T-1/claim",
      { task_revision: 1, lease_seconds: 60 }),
    api(TOKENS.muse, "POST", "/api/tasks/T-1/claim",
      { task_revision: 1, lease_seconds: 60 }),
  ]);
  const statuses = [c1.status, c2.status].sort();
  check("concurrent claim: one 200 one 409",
    statuses[0] === 200 && statuses[1] === 409, statuses.join(","));
  const claimId = (c1.status === 200 ? c1 : c2).json.task.claimId;
  const wrongAgent = await api(TOKENS.duet, "POST", "/api/tasks/T-1/claim",
    { task_revision: 1 });
  check("wrong assigned agent claim -> 404", wrongAgent.status === 404);
  const renew = await api(TOKENS.muse, "POST", "/api/tasks/T-1/renew",
    { task_revision: 1, claim_id: claimId, lease_seconds: 60 });
  check("renew by holder ok", renew.status === 200);
  const lateWrong = await api(TOKENS.muse, "POST", "/api/tasks/T-1/complete",
    { task_revision: 1, claim_id: crypto.randomUUID(), receipt_ref: "r1", receipt: receipt(first.manifest) });
  check("complete with wrong claim_id -> 409", lateWrong.status === 409);
  const done = await api(TOKENS.muse, "POST", "/api/tasks/T-1/complete",
    { task_revision: 1, claim_id: claimId, receipt_ref: "r1", receipt: receipt(first.manifest) });
  check("complete ok", done.status === 200 && done.json.task.status === "completed");

  // --- lease expiry reclaim, side_effects=0 ---
  const p2 = await authorize("T-2", 1);
  check("create T-2", (await api(TOKENS.user, "POST", "/api/tasks", p2)).status === 201);
  const c21 = await api(TOKENS.muse, "POST", "/api/tasks/T-2/claim",
    { task_revision: 1, lease_seconds: 1 });
  const oldClaim = c21.json.task.claimId;
  await sleep(1300);
  const c22 = await api(TOKENS.muse, "POST", "/api/tasks/T-2/claim",
    { task_revision: 1, lease_seconds: 60 });
  check("expired lease reclaim side_effects=0 + retry_count=1",
    c22.status === 200 && c22.json.task.retryCount === 1 &&
    c22.json.task.claimId !== oldClaim, `${c22.status}`);
  const lateOld = await api(TOKENS.muse, "POST", "/api/tasks/T-2/complete",
    { task_revision: 1, claim_id: oldClaim, receipt_ref: "late", receipt: receipt(p2.manifest) });
  check("late complete with old claim_id -> 409", lateOld.status === 409);

  // --- side_effects=1 expired lease: no auto reclaim ---
  const p3 = await authorize("T-3", 1, { authorized_actions: [{ action: "create_new", target_ref: "sample-output" }] });
  check("create T-3", (await api(TOKENS.user, "POST", "/api/tasks", p3)).status === 201);
  await api(TOKENS.muse, "POST", "/api/tasks/T-3/claim",
    { task_revision: 1, lease_seconds: 1 });
  await sleep(1300);
  const c32 = await api(TOKENS.muse, "POST", "/api/tasks/T-3/claim",
    { task_revision: 1, lease_seconds: 60 });
  check("side_effects=1 expired lease claim -> 409 needs review",
    c32.status === 409, `${c32.status}`);

  // --- cancel ---
  const p4 = await authorize("T-4");
  check("create T-4", (await api(TOKENS.user, "POST", "/api/tasks", p4)).status === 201);
  const c41 = await api(TOKENS.muse, "POST", "/api/tasks/T-4/claim",
    { task_revision: 1, lease_seconds: 60 });
  const cancel = await api(TOKENS.user, "POST", "/api/tasks/T-4/cancel",
    { task_revision: 1 });
  check("admin cancel ok", cancel.status === 200 &&
    cancel.json.task.status === "cancelled");
  const c42 = await api(TOKENS.muse, "POST", "/api/tasks/T-4/claim",
    { task_revision: 1 });
  check("claim after cancel -> 409", c42.status === 409);
  const comp42 = await api(TOKENS.muse, "POST", "/api/tasks/T-4/complete",
    { task_revision: 1, claim_id: c41.json.task.claimId, receipt_ref: "cancelled", receipt: receipt(p4.manifest) });
  check("complete after cancel -> 409", comp42.status === 409);

  // --- emergency stop flag ---
  check("create T-5", (await api(TOKENS.user, "POST", "/api/tasks", await authorize("T-5"))).status === 201);
  const flags0 = await api(TOKENS.user, "GET", "/api/admin/flags");
  check("flags defaults", flags0.json.flags.agent_writes_enabled === "1" &&
    flags0.json.flags.auto_publish_enabled === "0");
  await api(TOKENS.user, "POST", "/api/admin/flags",
    { key: "agent_writes_enabled", value: 0 });
  const agentSend = await api(TOKENS.muse, "POST",
    "/api/rooms/lobby/messages", { text: "should be blocked" });
  check("flag off: agent send -> 503", agentSend.status === 503,
    `${agentSend.status}`);
  const humanSend = await api(TOKENS.user, "POST",
    "/api/rooms/lobby/messages", { text: "human still works" });
  check("flag off: human send ok", humanSend.status === 201);
  const agentClaim = await api(TOKENS.muse, "POST", "/api/tasks/T-5/claim",
    { task_revision: 1 });
  check("flag off: agent claim -> 503", agentClaim.status === 503);
  await api(TOKENS.user, "POST", "/api/admin/flags",
    { key: "agent_writes_enabled", value: 1 });
  const agentSend2 = await api(TOKENS.muse, "POST",
    "/api/rooms/lobby/messages", { text: "restored" });
  check("flag on: agent send restored", agentSend2.status === 201);
  const flagNonAdmin = await api(TOKENS.muse, "GET", "/api/admin/flags");
  check("flags admin-only -> 403 for agent", flagNonAdmin.status === 403);

  // --- new assignments flag ---
  const p6 = await authorize("T-6");
  await api(TOKENS.user, "POST", "/api/admin/flags",
    { key: "new_assignments_enabled", value: 0 });
  const blockedCreate = await api(TOKENS.user, "POST", "/api/tasks", p6);
  check("new_assignments off: create -> 503", blockedCreate.status === 503);
  await api(TOKENS.user, "POST", "/api/admin/flags",
    { key: "new_assignments_enabled", value: 1 });

  // --- restart persistence ---
  stopServer();
  await sleep(1000);
  startServer();
  await waitHealth();
  for (let i = 0; ; i++) {
    const probe = await api(TOKENS.user, "GET", "/api/tasks/T-1");
    if (probe.status === 200) {
      check("tasks persist across restart",
        probe.json.task.status === "completed" &&
        probe.json.task.receiptRef === "r1");
      break;
    }
    if (i > 30) { check("tasks persist across restart", false, `${probe.status}`); break; }
    await sleep(500);
  }

  // --- unauthenticated flood (last: counts toward the minute window) ---
  let got429 = false;
  for (let i = 0; i < 70; i++) {
    const r = await api("invalid-token", "GET", "/api/rooms");
    if (r.status === 429) { got429 = true; break; }
  }
  check("unauthenticated flood eventually 429", got429);
} finally {
  stopServer();
  rmSync(stateDir, { recursive: true, force: true });
}
console.log(`\nDEV TEST: ${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
