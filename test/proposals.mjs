// Planning-proposal safety tests (lobby #270): a proposal must never
// become execution authority. Run from the repository root with
// node test/proposals.mjs. Local Miniflare only, synthetic seed.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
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
  outboundService: () => new Response(null, { status: 403 }),
}));
const seed = spawnSync(process.execPath, ["scripts/seed.mjs"],
  { encoding: "utf8" });
assert.equal(seed.status, 0);
const tokens = Object.fromEntries(
  seed.stderr.trim().split("\n").map(line => line.split("\t")));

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
    `${who} ${path} returned ${status} ${data.error ?? ""}`);
  return data;
}

try {
  const db = await mf.getD1Database("DB");
  for (const source of [readFileSync("schema.sql", "utf8"), seed.stdout]) {
    await db.batch(unstable_splitSqlQuery(source).map(sql => db.prepare(sql)));
  }
  const count = async table =>
    (await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first()).n;

  // Unauthenticated and AI creation are both refused (fail-closed:
  // no membership/scoped-policy path exists yet).
  await api(null, "proposals", undefined, 401);
  const denied = await api("muse", "proposals",
    { title: "AI idea", body: "please" }, 403);
  assert.equal(denied.code, "proposal_creation_not_authorized");
  assert.equal(await count("planning_proposals"), 0);

  // Operator registration works and is explicitly non-executable.
  const { proposal } = await api("user", "proposals", {
    title: "Pool step 2", body: "Design eligible claim",
    project_id: "office", client_request_id: "req-1",
  }, 201);
  assert.equal(proposal.status, "proposed");
  assert.equal(proposal.executable, false);
  assert.equal(proposal.proposedBy, "user");
  for (const field of ["assignee", "assignedAgentId", "claimId",
    "manifest", "approvalRef", "leaseExpiresAt"])
    assert(!(field in proposal), `proposal must not carry ${field}`);

  // Registration creates no task, approval or delivery.
  assert.equal(await count("tasks"), 0);
  assert.equal(await count("approvals"), 0);
  assert.equal(await count("delivery_outbox"), 0);

  // Idempotent replay returns the same row; changed content conflicts.
  const replay = await api("user", "proposals", {
    title: "Pool step 2", body: "Design eligible claim",
    project_id: "office", client_request_id: "req-1",
  }, 201);
  assert.equal(replay.proposal.id, proposal.id);
  assert.equal(await count("planning_proposals"), 1);
  const conflict = await api("user", "proposals", {
    title: "Different", body: "Design eligible claim",
    client_request_id: "req-1",
  }, 409);
  assert.equal(conflict.code, "proposal_request_conflict");

  // Authority-shaped fields are rejected, not ignored.
  for (const extra of [{ assigned_agent_id: "muse" },
    { manifest: {} }, { approval_ref: "x" }, { status: "approved" }]) {
    const rejected = await api("user", "proposals",
      { title: "t", body: "b", ...extra }, 400);
    assert.equal(rejected.code, "unsupported_proposal_field");
  }
  await api("user", "proposals", { title: "", body: "b" }, 400);
  assert.equal(await count("planning_proposals"), 1);

  // Listing: operator sees it, an agent sees none of it.
  assert.deepEqual(
    (await api("user", "proposals")).proposals.map(p => p.id),
    [proposal.id]);
  assert.deepEqual((await api("muse", "proposals")).proposals, []);

  // No conversion path: the proposal id is not a claimable task and
  // there is no proposal claim/convert route.
  await api("muse", `tasks/${proposal.id}/claim`,
    { task_revision: 1 }, 404);
  await api("user", `proposals/${proposal.id}/convert`, {}, 404);
  await api("user", `proposals/${proposal.id}/claim`, {}, 404);
  assert.equal(await count("tasks"), 0);
  assert.equal(await count("delivery_outbox"), 0);

  console.log("planning proposals: authority-free registration OK");
} finally {
  await mf.dispose();
}
