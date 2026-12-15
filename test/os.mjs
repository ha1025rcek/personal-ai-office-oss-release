// Run from the repo root with node --test test/os.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { manifest, receipt } from "./os-fixtures.mjs";

const fromWrangler = createRequire(import.meta.resolve("wrangler"));
const fromSDK = createRequire(import.meta.resolve("@modelcontextprotocol/sdk/client/index.js"));
const { build } = fromWrangler("esbuild");
const Ajv = fromSDK("ajv/dist/2020");
const formats = fromSDK("ajv-formats");
const ajv = new Ajv({ strictTypes: false });
formats(ajv);
function schema(name) {
  return ajv.compile(JSON.parse(readFileSync("docs/os-reference/" + name + ".schema.json", "utf8")));
}

const { outputFiles } = await build({
  entryPoints: ["src/os.ts"], bundle: true, write: false, format: "esm", target: "es2022",
});
const { validateManifest, validateReceipt, digest, toOSProposals } = await import(
  "data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64")
);

test("OS reference schemas and executable documents agree on required fields", () => {
  const m = manifest();
  const r = receipt(m);
  for (const [doc, name, validate] of [
    [m, "task-manifest", validateManifest], [r, "task-receipt", input => validateReceipt(input, m)],
  ]) {
    const valid = schema(name);
    assert.ok(valid(validate(doc)));
    for (const field of Object.keys(doc)) {
      const copy = { ...doc };
      delete copy[field];
      assert.equal(valid(copy), false, field);
      assert.throws(() => validate(copy), { status: 400 }, field);
    }
    assert.throws(() => validate({ ...doc, unexpected: true }), { status: 400 });
  }
});

test("scope, classification, deadline, policy and revision restrictions", () => {
  for (const change of [
    { status: "proposed" }, { classification: "L2" }, { approval_ref: " " },
    { expires_at: "2026-02-30T00:00:00Z" }, { created_at: "2099-01-01T00:00:00Z" },
    { expires_at: "2001-01-01T00:00:00Z" }, { registry_revision: 1e20 },
    { revision: 0 }, { base_revision: -1 }, { policy_commit: "0".repeat(40) },
    { policy_commit: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }, // Unpublished OS HEAD must not authorize execution.
    { acceptance_criteria: ["a", "a"] }, { forbidden_actions: ["read"] },
    { input_refs: ["*"], authorized_actions: [{ action: "read", target_ref: "*" }] },
    { output_location: "../parent" },
    { authorized_actions: [...manifest().authorized_actions, ...manifest().authorized_actions] },
    { authorized_actions: [{ action: "read", target_ref: "not-approved" }] },
    { authorized_actions: [{ action: "create_new", target_ref: "elsewhere" }] },
    { authorized_actions: [{ action: "delete", target_ref: "sample-input" }] },
  ]) assert.throws(() => validateManifest(manifest(change)), { status: 400 });
});

test("exact task, agent, timestamp, evidence and criteria required", () => {
  const m = manifest();
  const first = receipt(m).acceptance_results[0];
  for (const change of [
    { task_id: "other" }, { task_revision: 2 }, { agent_id: "other" },
    { created_at: "2001-01-01T00:00:00Z" }, { created_at: "2099-01-01T00:00:00Z" },
    { pending_items: ["unfinished"] }, { completed_items: [] }, { blockers: ["stop"] },
    { acceptance_results: [first, first] },
    { acceptance_results: [{ ...first, evidence: " " }] },
    { acceptance_results: [{ ...first, criterion: "other" }] },
    { acceptance_results: [{ ...first, result: "unverified" }] },
  ]) assert.throws(() => validateReceipt(receipt(m, change), m), { status: 400 });
  for (const status of ["partial", "blocked", "ready_for_review"]) {
    const report = receipt(m, { status, acceptance_results: [{ ...first, result: "unverified" }] });
    assert.deepEqual(validateReceipt(report, m), report);
  }
});

test("side effects require verified output at approved location", () => {
  const m = validateManifest(manifest({ authorized_actions: [
    ...manifest().authorized_actions, { action: "create_new", target_ref: "sample-output" },
  ] }));
  const output = {
    file_id: "test", url: "https://example.invalid/file/test", parent_ref: m.output_location,
    readback_status: "verified", content_verification: "verified", permission_verification: "verified",
  };
  const r = receipt(m, { outputs: [output] });
  assert.deepEqual(validateReceipt(r, m), r);
  assert.throws(() => validateReceipt(r, manifest({ created_at: m.created_at })), { status: 400 });
  for (const outputs of [
    [], [output, output], [{ ...output, parent_ref: "other" }],
    [{ ...output, url: "javascript:void(0)" }], [{ ...output, readback_status: "unverified" }],
    [{ ...output, content_verification: "unverified" }], [{ ...output, permission_verification: "unverified" }],
  ]) assert.throws(() => validateReceipt({ ...r, outputs }, m), { status: 400 });
});

test("stable digests and passive, minimized proposals for expired historical records", async () => {
  assert.equal(await digest({ a: 1, b: 2 }), await digest({ b: 2, a: 1 }));
  assert.notEqual(await digest(["a", "b"]), await digest(["b", "a"]));
  const m = manifest({
    classification: "L1", objective: "DO_NOT_EXPORT",
    created_at: "2000-01-01T00:00:00Z", expires_at: "2000-01-02T00:00:00Z",
  });
  const r = receipt(m, { created_at: "2000-01-01T12:00:00Z", completed_items: ["DO_NOT_EXPORT"] });
  assert.throws(() => validateManifest(m), { status: 400 });
  const result = await toOSProposals(m, r);
  assert.equal(result.approval_required, true);
  assert.equal(result.memory.source_kind, "agent_report");
  assert.equal(schema("memory-change-event")(result.memory), true);
  assert.equal(result.skill.independent_review_required, true);
  assert.equal(result.eval.synthetic_case, result.learning.regression_test);
  assert.doesNotMatch(JSON.stringify(result), /DO_NOT_EXPORT|sample-approval/);
  assert.deepEqual(await toOSProposals(m, r), result);
  assert.equal((await toOSProposals({ ...m, classification: "L0" }, r)).memory, null);
  await assert.rejects(toOSProposals(m, { ...r, task_revision: 2 }), { status: 400 });
});

test("Muse fixtures match OS v0.1 but neither proposed work nor unapproved policy is executable", () => {
  const load = name => JSON.parse(readFileSync("docs/ops/" + name + "-synthetic.json", "utf8"));
  const proposal = load("manifest");
  const report = load("receipt");
  assert.ok(schema("task-manifest")(proposal));
  assert.ok(schema("task-receipt")(report));
  assert.equal(proposal.policy_commit, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
  assert.equal(report.agent_id, proposal.assigned_agent_id);
  assert.throws(() => validateManifest(proposal), { status: 400 });
  assert.throws(() => validateManifest(manifest({
    policy_commit: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  })), { status: 400 });
  assert.throws(() => validateManifest(manifest({ schema_version: "0.2" })), { status: 400 });
});
