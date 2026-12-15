// Run from the repo root with node --test test/mentions.mjs
// Unit tests for structured mention resolution (issue #10) and the
// dispatcher backoff curve. No Worker or D1 needed.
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

const { resolveMentions, parseMentions, mentionNameFor } = await load("src/mentions.ts");
const { backoffSeconds, MAX_DELIVERY_ATTEMPTS, selectAssignee } = await load("src/dispatch.ts");

const muse = { id: "muse", displayName: "AgentOne", aliases: ["helper"] };
const muse2 = { id: "agent-02", displayName: "AgentTwo", aliases: [] };
const agentBA = { id: "agent-b-a", displayName: "AgentB", aliases: [] };
const agentBB = { id: "agent-b-b", displayName: "AgentB", aliases: [] };
const shadow = { id: "shadow", displayName: "그림자", aliases: ["muse"] };

test("ambiguous shared display name resolves to nobody and reports candidates", () => {
  const r = resolveMentions("@AgentB 봐줘", [agentBA, agentBB]);
  assert.deepEqual(r.resolved, []);
  assert.deepEqual(r.ambiguous, [{ token: "AgentB", candidateIds: ["agent-b-a", "agent-b-b"] }]);
  assert.deepEqual(parseMentions("@AgentB 봐줘", [agentBA, agentBB]), []);
});

test("canonical id outranks another participant's identical alias", () => {
  const r = resolveMentions("@muse 확인해줘", [muse, shadow]);
  assert.deepEqual(r.resolved, ["muse"]);
  assert.deepEqual(r.ambiguous, []);
});

test("longest name wins over a shorter prefix id", () => {
  assert.deepEqual(parseMentions("@agent-02 봐줘", [muse, muse2]), ["agent-02"]);
  assert.deepEqual(parseMentions("@muse 봐줘", [muse, muse2]), ["muse"]);
});

test("korean particles still terminate a mention", () => {
  assert.deepEqual(parseMentions("@AgentTwo에게 전달해줘", [muse, muse2]), ["agent-02"]);
  assert.deepEqual(parseMentions("@helper아 봐줘", [muse]), ["muse"]);
});

test("emails and glued words are not mentions", () => {
  const r = resolveMentions("메일 a@muse.dev 로 보내줘", [muse]);
  assert.deepEqual(r.resolved, []);
  assert.deepEqual(r.unresolved, []);
});

test("unknown @tokens are reported unresolved, never guessed", () => {
  const r = resolveMentions("@없는사람 봐줘", [muse]);
  assert.deepEqual(r.resolved, []);
  assert.deepEqual(r.unresolved, ["없는사람"]);
});

test("structured ids validate against membership and merge with text", () => {
  const r = resolveMentions("@muse 봐줘", [muse, muse2], ["agent-02", "ghost", "muse"]);
  assert.deepEqual(r.resolved, ["muse", "agent-02"]);
  assert.deepEqual(r.unresolved, ["ghost"]);
});

test("mentionNameFor stays the human insert label; routing is canonical", () => {
  assert.equal(mentionNameFor(muse), "helper");
  assert.equal(mentionNameFor(muse2), "AgentTwo");
  // The label may collide, but resolution still routes by id.
  assert.deepEqual(parseMentions("@muse 봐줘", [muse, shadow]), ["muse"]);
});

test("assignment ranking filters hard gates before evaluation, reliability, cost, load", () => {
  const candidates = [
    { participantId: "cheap-unauthorized", authorized: false, capabilities: ["code"], available: true, costRank: 1, evalScore: 99 },
    { participantId: "no-capability", authorized: true, capabilities: [], available: true, costRank: 1, evalScore: 99 },
    { participantId: "offline", authorized: true, capabilities: ["code"], available: false, costRank: 1, evalScore: 99 },
    { participantId: "no-quota", authorized: true, capabilities: ["code"], available: true, quotaHeadroom: false, costRank: 1, evalScore: 99 },
    { participantId: "pricey-good", authorized: true, capabilities: ["code"], available: true, costRank: 5, evalScore: 90, reliability: 0.9, load: 3 },
    { participantId: "cheap-ok", authorized: true, capabilities: ["code", "review"], available: true, costRank: 2, evalScore: 50, reliability: 0.99, load: 0 },
  ];
  const sel = selectAssignee(candidates, ["code"]);
  // Evaluation outranks cost: the better-measured runner wins.
  assert.equal(sel.selected, "pricey-good");
  assert.deepEqual(sel.rejected.map(r => r.reason),
    ["not_authorized", "missing_capability:code", "unavailable", "no_quota_headroom"]);
  // Equal evaluation: reliability, then cost, then load decide.
  const tie = selectAssignee([
    { participantId: "b-agent", authorized: true, capabilities: [], available: true, evalScore: 20, reliability: 0.5, costRank: 1, load: 0 },
    { participantId: "a-agent", authorized: true, capabilities: [], available: true, evalScore: 20, reliability: 0.9, costRank: 9, load: 5 },
  ], []);
  assert.equal(tie.selected, "a-agent");
  assert.equal(selectAssignee([], []).selected, null);
});

test("with no coding-agent capability available, only beyond-capability work is held", () => {
  // General agents only: nobody holds the specialized capability
  // (issue #19: the system must stay operational with no specialized
  // coding agent available).
  const generalists = [
    { participantId: "analyst", authorized: true, capabilities: ["analysis", "docs"], available: true, evalScore: 80 },
    { participantId: "fixer", authorized: true, capabilities: ["analysis", "simple-fix", "code"], available: true, evalScore: 60 },
  ];
  // Work beyond every verified capability is held (selected null),
  // never downgraded to an underqualified assignee.
  const held = selectAssignee(generalists, ["coding-agent"]);
  assert.equal(held.selected, null);
  assert.deepEqual(held.rejected.map(r => r.reason),
    ["missing_capability:coding-agent", "missing_capability:coding-agent"]);
  // Partial capability does not pass a multi-capability requirement.
  assert.equal(selectAssignee(generalists, ["analysis", "coding-agent"]).selected, null);
  // Basic operations inside verified capability (including routine code) keep flowing.
  assert.equal(selectAssignee(generalists, ["analysis"]).selected, "analyst");
  assert.equal(selectAssignee(generalists, ["simple-fix"]).selected, "fixer");
  assert.equal(selectAssignee(generalists, ["code"]).selected, "fixer");
  assert.equal(selectAssignee(generalists, []).selected, "analyst");
  // An offline specialist is rejected as unavailable and still holds coding-agent work.
  const offlineSpecialist = [...generalists,
    { participantId: "coder-offline", authorized: true, capabilities: ["code", "coding-agent"], available: false, evalScore: 95 }];
  const heldOffline = selectAssignee(offlineSpecialist, ["coding-agent"]);
  assert.equal(heldOffline.selected, null);
  assert.equal(heldOffline.rejected.find(r => r.participantId === "coder-offline")?.reason, "unavailable");
  // Once a specialist is available, the held class of work assigns again.
  const withSpecialist = [...generalists,
    { participantId: "coder", authorized: true, capabilities: ["coding-agent"], available: true, evalScore: 10 }];
  assert.equal(selectAssignee(withSpecialist, ["coding-agent"]).selected, "coder");
});

test("backoff grows with attempts and caps at one hour", () => {
  const noJitter = () => 0;
  assert.equal(backoffSeconds(1, noJitter), 3); // 5 * 0.5 rounded
  assert.ok(backoffSeconds(3, noJitter) > backoffSeconds(1, noJitter));
  assert.ok(backoffSeconds(30, () => 1) <= 3600);
  assert.equal(MAX_DELIVERY_ATTEMPTS, 10);
});
