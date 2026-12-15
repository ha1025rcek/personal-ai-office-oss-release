// Local integration tests for the delivery outbox and dispatcher.
// Run from the repository root with node test/dispatch.mjs.
// Use Wrangler's pinned workerd simulator. No persisted D1 or real credentials.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { unstable_splitSqlQuery } from "wrangler";
import { manifest, receipt } from "./os-fixtures.mjs";
import {
  createRunner, DedupeStore, workKeyFor, workBranchFor, existingWorkClaim,
} from "../client/runner.mjs";

const requireWrangler = createRequire(import.meta.resolve("wrangler"));
const { build } = requireWrangler("esbuild");
const { Miniflare, convertV4MiniflareOptions } = requireWrangler("miniflare");
const { outputFiles } = await build({
  entryPoints: ["src/index.ts"], bundle: true, write: false, format: "esm",
  target: "es2022", external: ["node:*", "cloudflare:*"], conditions: ["workerd", "worker"],
});
const telegramCalls = [];
// Controllable Telegram failure modes for alert-send tests:
// "ok" | "http500" | "okfalse" | "drop".
let telegramMode = "ok";
const mf = new Miniflare(convertV4MiniflareOptions({
  script: outputFiles[0].text, modules: true, compatibilityDate: "2026-12-01",
  compatibilityFlags: ["nodejs_compat"], d1Databases: ["DB"],
  bindings: {
    TELEGRAM_BOT_TOKEN: "test-bot-token",
    TELEGRAM_CHAT_ID: "4242",
    TELEGRAM_API_BASE: "http://telegram.test",
    MENTION_NOTIFY_PARTICIPANT_IDS: "",
  },
  outboundService: async request => {
    if (String(request.url).startsWith("http://telegram.test/")) {
      telegramCalls.push(JSON.parse(await request.text()));
      if (telegramMode === "http500")
        return new Response("upstream error", { status: 500 });
      if (telegramMode === "okfalse")
        return Response.json({ ok: false, error_code: 400, description: "bad request" });
      if (telegramMode === "drop")
        throw new Error("connection reset");
      return Response.json({ ok: true });
    }
    return new Response(null, { status: 403 });
  },
}));
const seed = spawnSync(process.execPath, ["scripts/seed.mjs"], { encoding: "utf8" });
assert.equal(seed.status, 0);
const tokens = Object.fromEntries(seed.stderr.trim().split("\n").map(line => line.split("\t")));
const sha256 = s => createHash("sha256").update(s).digest("hex");
// Extra members for collision cases: two participants sharing one
// display name, and one whose alias shadows muse's canonical id.
for (const [id, displayName, aliases] of [
  ["agent-b-a", "AgentB", []],
  ["agent-b-b", "AgentB", []],
  ["shadow", "그림자", ["muse"]],
]) {
  tokens[id] = "test-token-" + id;
  seed.stdout += `\nINSERT INTO participants (id, display_name, kind, is_admin, aliases, token_hash)
    VALUES ('${id}', '${displayName}', 'agent', 0, '${JSON.stringify(aliases)}', '${sha256(tokens[id])}');
    INSERT OR IGNORE INTO room_members (room_id, participant_id) VALUES ('lobby', '${id}');`;
}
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
const flag = (key, value) => api("user", "admin/flags", { key, value });
const send = (who, body, expected = 201) => api(who, "rooms/lobby/messages", body, expected);
const deliveriesOf = async (who, status) =>
  (await api(who, "deliveries" + (status ? "?status=" + status : ""))).deliveries;
const claim = (who, lease_seconds = 60) =>
  api(who, "deliveries/claim", { limit: 20, lease_seconds }).then(d => d.deliveries);
const evidenceFor = (delivery, ref = "run-" + delivery.id) => ({
  kind: "model_turn", ref,
  started_at: delivery.attemptStartedAt,
  completed_at: new Date().toISOString(),
});
const ackWithEvidence = (who, delivery, evidence = evidenceFor(delivery)) =>
  api(who, "deliveries/" + delivery.id + "/ack", {
    attempt_fence: delivery.attemptFence, execution_evidence: evidence,
  });
const ackRaw = (who, delivery, body, expected) =>
  api(who, "deliveries/" + delivery.id + "/ack", body, expected);


async function propose(task_id) {
  const { approval } = await api("muse", "approvals", {
    kind: "task", title: task_id, body: "Review synthetic manifest",
    payload: { manifest: manifest({ task_id }), max_retries: 0, manifest_ref: "manifest-" + task_id },
  }, 201);
  return approval.payload;
}

try {
  const db = await mf.getD1Database("DB");
  for (const source of [readFileSync("schema.sql", "utf8"), seed.stdout]) {
    await db.batch(unstable_splitSqlQuery(source).map(sql => db.prepare(sql)));
  }
  const outboxRows = async () =>
    (await db.prepare("SELECT * FROM delivery_outbox ORDER BY id").all()).results;

  // Dispatcher ships off: mentions enqueue durably but nothing claims.
  const first = (await send("user", { text: "@muse 첫 확인" })).sent;
  assert.deepEqual(first.mentions, ["muse"]);
  assert.equal((await outboxRows()).length, 1);
  assert.equal((await outboxRows())[0].status, "pending");
  assert.deepEqual(await claim("muse"), []);

  await flag("dispatcher_enabled", 1);
  const claimed = await claim("muse");
  assert.equal(claimed.length, 1);
  assert.equal(claimed[0].eventType, "mention");
  assert.equal(claimed[0].sourceMessageId, first.id);
  assert.equal(claimed[0].attempts, 1);
  const acked = await ackWithEvidence("muse", claimed[0]);
  assert.equal(acked.delivery.status, "acked");
  assert.deepEqual(await claim("muse"), []);
  console.log("mention enqueue, flag gate, claim and ack OK");
  assert.equal(acked.delivery.executionEvidence.verification, "runner_receipt");

  // ACK safety (#26): no evidence, log-only evidence and a wrong
  // fence all fail closed; the current fence with evidence ACKs.
  await send("user", { text: "@muse 증거 테스트" });
  const evClaim = await claim("muse");
  assert.equal(evClaim.length, 1);
  assert.ok(evClaim[0].attemptFence, "claim returns an attempt fence");
  await ackRaw("muse", evClaim[0], {}, 400);
  await ackRaw("muse", evClaim[0], {
    attempt_fence: evClaim[0].attemptFence,
    execution_evidence: { kind: "log_only", ref: "console.log" },
  }, 400);
  await ackRaw("muse", evClaim[0], {
    attempt_fence: "00000000000000000000000000000000",
    execution_evidence: evidenceFor(evClaim[0]),
  }, 409);
  const stillLeased = (await deliveriesOf("muse")).find(d => d.id === evClaim[0].id);
  assert.equal(stillLeased.status, "leased");
  assert.equal(stillLeased.attemptFence, null, "list views redact the fence");
  const evAcked = await ackWithEvidence("muse", evClaim[0]);
  assert.equal(evAcked.delivery.status, "acked");
  console.log("ACK evidence and fence gates OK");

  // message_posted requires exact delivery/source correlation:
  // an unrelated later message by the recipient is not evidence;
  // only the recipient's reply to the source message ACKs.
  // Backdate message timestamps so this fast local suite stays
  // under the per-minute send rate limit.
  await db.prepare("UPDATE messages SET created_at = datetime('now', '-120 seconds')").run();
  const corrMsg = (await send("user", { text: "@muse 상관관계 테스트" })).sent;
  const corrClaim = await claim("muse");
  assert.equal(corrClaim.length, 1);
  const unrelated = (await send("muse", { text: "무관한 후속 메시지" })).sent;
  await ackRaw("muse", corrClaim[0], {
    attempt_fence: corrClaim[0].attemptFence,
    execution_evidence: { kind: "message_posted", ref: String(unrelated.id) },
  }, 409);
  // A reply to the source message by someone else is not the
  // recipient's execution evidence.
  const otherReply = (await send("user", { text: "타인 답장", reply_to: corrMsg.id })).sent;
  await ackRaw("muse", corrClaim[0], {
    attempt_fence: corrClaim[0].attemptFence,
    execution_evidence: { kind: "message_posted", ref: String(otherReply.id) },
  }, 409);
  // The recipient's reply to a different message does not
  // correlate with this delivery either.
  const wrongTarget = (await send("muse", { text: "다른 대상 답장", reply_to: unrelated.id })).sent;
  await ackRaw("muse", corrClaim[0], {
    attempt_fence: corrClaim[0].attemptFence,
    execution_evidence: { kind: "message_posted", ref: String(wrongTarget.id) },
  }, 409);
  // Multi-room: the recipient's reply to the source message in a
  // different room is not evidence for this room's delivery.
  await db.prepare("INSERT OR IGNORE INTO rooms (id, name) VALUES ('other-room', 'Other Room')").run();
  await db.prepare(
    "INSERT OR IGNORE INTO room_members (room_id, participant_id) VALUES ('other-room', 'user'), ('other-room', 'muse')",
  ).run();
  const otherRoomReply = await db.prepare(
    `INSERT INTO messages (room_id, author_id, body, reply_to)
     VALUES ('other-room', 'muse', '다른 방 답장', ?) RETURNING id`,
  ).bind(corrMsg.id).first();
  await ackRaw("muse", corrClaim[0], {
    attempt_fence: corrClaim[0].attemptFence,
    execution_evidence: { kind: "message_posted", ref: String(otherRoomReply.id) },
  }, 409);
  const corrReply = (await send("muse", { text: "상관관계 답장", reply_to: corrMsg.id })).sent;
  const corrAcked = await ackWithEvidence("muse", corrClaim[0], {
    kind: "message_posted", ref: String(corrReply.id),
  });
  assert.equal(corrAcked.delivery.status, "acked");
  assert.equal(corrAcked.delivery.executionEvidence.verification, "server");
  console.log("message_posted exact correlation OK");

  // Provider receipts are bounded by the delivery window: a
  // window starting before the delivery existed or completing
  // in the future is rejected, and an accepted receipt stays
  // runner_receipt grade (never server-verified).
  await send("user", { text: "@muse 증거 창 테스트" });
  const winClaim = await claim("muse");
  assert.equal(winClaim.length, 1);
  await ackRaw("muse", winClaim[0], {
    attempt_fence: winClaim[0].attemptFence,
    execution_evidence: {
      kind: "model_turn", ref: "too-early",
      started_at: "2000-01-01T00:00:00.000Z",
      completed_at: new Date().toISOString(),
    },
  }, 409);
  await ackRaw("muse", winClaim[0], {
    attempt_fence: winClaim[0].attemptFence,
    execution_evidence: {
      kind: "model_turn", ref: "from-the-future",
      started_at: winClaim[0].attemptStartedAt,
      completed_at: new Date(Date.now() + 3_600_000).toISOString(),
    },
  }, 409);
  // Skew boundary: starting 6s before the delivery existed is
  // rejected; starting 4s before (inside the 5s skew) is not.
  const deliveryStart = Date.parse(winClaim[0].createdAt);
  await ackRaw("muse", winClaim[0], {
    attempt_fence: winClaim[0].attemptFence,
    execution_evidence: {
      kind: "model_turn", ref: "outside-skew",
      started_at: new Date(deliveryStart - 6000).toISOString(),
      completed_at: new Date().toISOString(),
    },
  }, 409);
  const winAcked = await ackWithEvidence("muse", winClaim[0], {
    kind: "model_turn", ref: "inside-skew",
    started_at: new Date(deliveryStart - 4000).toISOString(),
    completed_at: new Date().toISOString(),
  });
  assert.equal(winAcked.delivery.status, "acked");
  assert.equal(winAcked.delivery.executionEvidence.verification, "runner_receipt");
  console.log("provider receipt delivery-window bounds OK");

  // Expired attempt: ACK after the deadline is blocked, the next
  // claim rotates the fence, and the superseded fence stays blocked.
  await send("user", { text: "@muse 만료 테스트" });
  const expClaim = await claim("muse", 1);
  assert.equal(expClaim.length, 1);
  await sleep(1200);
  await ackRaw("muse", expClaim[0], {
    attempt_fence: expClaim[0].attemptFence,
    execution_evidence: evidenceFor(expClaim[0]),
  }, 409);
  const rotated = await claim("muse");
  assert.equal(rotated.length, 1);
  assert.equal(rotated[0].attempts, 2);
  assert.notEqual(rotated[0].attemptFence, expClaim[0].attemptFence);
  await ackRaw("muse", rotated[0], {
    attempt_fence: expClaim[0].attemptFence,
    execution_evidence: evidenceFor(rotated[0]),
  }, 409);
  await ackWithEvidence("muse", rotated[0]);
  console.log("expired and superseded attempt ACK blocks OK");

  // Delivered-but-unconfirmed: past the ACK deadline the row
  // recovers to pending with backoff and a rotated fence; at the
  // attempt cap it dead-letters with a recorded reason.
  await send("user", { text: "@muse 미확인 테스트" });
  const delClaim = await claim("muse", 60);
  assert.equal(delClaim.length, 1);
  await db.prepare(
    `UPDATE delivery_outbox SET status = 'delivered',
       delivered_at = '2000-01-01T00:00:00.000Z',
       ack_deadline_at = '2000-01-01T00:00:00.000Z',
       lease_expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?`)
    .bind(delClaim[0].id).run();
  assert.deepEqual(await claim("muse"), [], "recovery backs off before requeue");
  const recoveredRow = (await deliveriesOf("user")).find(d => d.id === delClaim[0].id);
  assert.equal(recoveredRow.status, "pending");
  assert.equal(recoveredRow.lastError, "delivered_unconfirmed");
  await db.prepare("UPDATE delivery_outbox SET next_attempt_at = '2000-01-01T00:00:00.000Z' WHERE id = ?")
    .bind(delClaim[0].id).run();
  const delReclaim = await claim("muse");
  assert.equal(delReclaim.length, 1);
  assert.equal(delReclaim[0].attempts, 2);
  assert.notEqual(delReclaim[0].attemptFence, delClaim[0].attemptFence);
  await ackWithEvidence("muse", delReclaim[0]);

  await send("user", { text: "@muse 미확인 종단 테스트" });
  const capClaim = await claim("muse", 60);
  assert.equal(capClaim.length, 1);
  await db.prepare(
    `UPDATE delivery_outbox SET status = 'delivered', attempts = 10,
       ack_deadline_at = '2000-01-01T00:00:00.000Z',
       lease_expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?`)
    .bind(capClaim[0].id).run();
  assert.deepEqual(await claim("muse"), []);
  const capRow = (await deliveriesOf("user", "dead")).find(d => d.id === capClaim[0].id);
  assert.equal(capRow.terminalReason, "delivered_unconfirmed_attempts_exhausted");
  console.log("delivered-unconfirmed recovery and terminal state OK");

  // Historical backlog: a replay-ineligible row is never claimed.
  await db.prepare(
    `INSERT INTO delivery_outbox
       (event_type, room_id, recipient_participant_id, idempotency_key, status, replay_eligible, terminal_reason)
     VALUES ('mention', 'lobby', 'muse', 'mention:historical:muse', 'pending', 0, 'historical_backlog_not_replayed')`)
    .run();
  assert.deepEqual(await claim("muse"), []);
  const historicalRow = (await deliveriesOf("user")).find(d => d.idempotencyKey === "mention:historical:muse");
  assert.equal(historicalRow.replayEligible, false);
  console.log("historical backlog replay block OK");

  // Ambiguous shared display name: recorded for nobody, dispatched to nobody.
  const amb = (await send("user", { text: "@AgentB 봐줘" })).sent;
  assert.deepEqual(amb.mentions, []);
  assert.deepEqual(amb.mentionDiagnostics.ambiguous,
    [{ token: "AgentB", candidateIds: ["agent-b-a", "agent-b-b"] }]);
  assert.equal((await outboxRows()).filter(r => r.source_message_id === amb.id).length, 0);
  assert.deepEqual(await claim("agent-b-a"), []);
  assert.deepEqual(await claim("agent-b-b"), []);

  // Canonical id beats another participant's identical alias.
  const canon = (await send("user", { text: "@muse 다시 확인" })).sent;
  assert.deepEqual(canon.mentions, ["muse"]);
  assert.equal(canon.mentionDiagnostics, undefined);
  assert.deepEqual(await claim("shadow"), []);
  const canonClaim = await claim("muse");
  assert.equal(canonClaim.length, 1);
  await ackWithEvidence("muse", canonClaim[0]);
  console.log("ambiguous mention and canonical precedence OK");

  // Structured mention_ids: members resolve, non-members are diagnostics.
  const structured = (await send("user", { text: "구조화 멘션", mention_ids: ["duet", "ghost"] })).sent;
  assert.deepEqual(structured.mentions, ["duet"]);
  assert.deepEqual(structured.mentionDiagnostics.unresolved, ["ghost"]);
  const duetClaim = await claim("duet");
  assert.equal(duetClaim.length, 1);
  await ackWithEvidence("duet", duetClaim[0]);

  // Idempotent resend: one message, one outbox row; changed recipients conflict.
  const dupBody = { text: "@duet 중복 방지", client_msg_id: "dup-1" };
  const dup1 = (await send("muse", dupBody)).sent;
  const dup2 = (await send("muse", dupBody, 200)).sent;
  assert.equal(dup2.id, dup1.id);
  assert.equal(dup2.duplicate, true);
  assert.equal((await outboxRows()).filter(r => r.source_message_id === dup1.id).length, 1);
  await send("muse", { ...dupBody, mention_ids: ["user"] }, 409);
  const dupClaim = await claim("duet");
  assert.equal(dupClaim.length, 1);
  await ackWithEvidence("duet", dupClaim[0]);
  console.log("structured ids and idempotent resend OK");

  // Reply events reach the original author.
  const reply = (await send("duet", { text: "답장입니다", reply_to: dup1.id })).sent;
  const replyClaim = await claim("muse");
  assert.equal(replyClaim.length, 1);
  assert.equal(replyClaim[0].eventType, "reply");
  assert.equal(replyClaim[0].sourceMessageId, reply.id);
  await ackWithEvidence("muse", replyClaim[0]);
  console.log("reply delivery OK");

  // Lease expiry + emergency stop: no revival while stopped, reclaim after.
  const stopMsg = (await send("user", { text: "@muse 중지 테스트" })).sent;
  const leased = await claim("muse", 1);
  assert.equal(leased.length, 1);
  await sleep(1200);
  await api("user", "admin/stop", {});
  assert.deepEqual(await claim("muse"), []);
  const duringStop = (await deliveriesOf("user")).find(d => d.id === leased[0].id);
  assert.equal(duringStop.status, "leased"); // not revived, not delivered
  await flag("agent_writes_enabled", 1);
  await flag("dispatcher_enabled", 1);
  const reclaimed = await claim("muse");
  assert.equal(reclaimed.length, 1);
  assert.equal(reclaimed[0].id, leased[0].id);
  assert.equal(reclaimed[0].attempts, 2);
  await ackWithEvidence("muse", reclaimed[0]);
  console.log("emergency-stop lease handling OK");

  // Attempts cap: repeated failures dead-letter, stay visible, and
  // record exactly one minimal-metadata alert (#30).
  await send("user", { text: "@duet 실패 테스트" });
  let deadId = null;
  let lastDeadFence = null;
  for (let i = 0; i < 10; i++) {
    const batch = await claim("duet");
    assert.equal(batch.length, 1, "attempt " + (i + 1));
    deadId = batch[0].id;
    lastDeadFence = batch[0].attemptFence;
    const failed = await api("duet", "deliveries/" + deadId + "/fail", { error: "boom", attempt_fence: batch[0].attemptFence });
    if (i < 9) {
      assert.equal(failed.delivery.status, "pending");
      await db.prepare("UPDATE delivery_outbox SET next_attempt_at = '2000-01-01T00:00:00.000Z' WHERE id = ?")
        .bind(deadId).run();
    } else {
      assert.equal(failed.delivery.status, "dead");
      assert.equal(failed.delivery.attempts, 10);
      assert.equal(failed.delivery.recoveryGeneration, 0);
      assert.equal(failed.delivery.executionUnknown, false);
    }
  }
  assert.deepEqual(await claim("duet"), []);
  assert.ok((await deliveriesOf("user", "dead")).some(d => d.id === deadId));
  const deadAlerts = (await db.prepare(
    "SELECT * FROM delivery_alerts WHERE delivery_id = ?",
  ).bind(deadId).all()).results;
  assert.equal(deadAlerts.length, 1, "exactly one alert record per dead-letter");
  assert.equal(deadAlerts[0].reason_code, "attempts_exhausted");
  assert.equal(deadAlerts[0].attempts, 10);
  await claim("duet");
  assert.equal((await db.prepare(
    "SELECT COUNT(*) AS n FROM delivery_alerts WHERE delivery_id = ?",
  ).bind(deadId).first()).n, 1, "repeated reclaim passes never duplicate the alert");
  await api("muse", "deliveries/alerts", undefined, 403);
  const operatorAlerts = (await api("user", "deliveries/alerts")).alerts
    .filter(a => a.deliveryId === deadId);
  assert.equal(operatorAlerts.length, 1);
  assert.equal(operatorAlerts[0].reasonCode, "attempts_exhausted");
  // The Telegram alert carries ids, reason codes and counts only.
  let sentAlert = null;
  for (let i = 0; i < 30 && !sentAlert; i++) {
    sentAlert = (await db.prepare(
      "SELECT * FROM delivery_alerts WHERE delivery_id = ? AND notification_status = 'sent'",
    ).bind(deadId).first()) ?? null;
    if (!sentAlert) await sleep(100);
  }
  assert.ok(sentAlert, "dead-letter alert notification sent");
  const deadTelegram = telegramCalls.filter(c => c.text.includes("Delivery #" + deadId));
  assert.equal(deadTelegram.length, 1, "exactly one Telegram send for the alert");
  assert.ok(deadTelegram[0].text.includes("attempts_exhausted"));
  assert.ok(deadTelegram[0].text.includes("attempts 10"));
  assert.ok(!deadTelegram[0].text.includes("실패 테스트"), "alert never carries the message body");
  assert.ok(!deadTelegram[0].text.includes("duet"), "alert never carries the recipient name");
  console.log("dead-letter after attempts cap with single alert OK");

  // Alert reason codes are whitelist-mapped: a dead row whose
  // terminal reason and last_error carry free text still alerts
  // with the generic code, and the text never reaches Telegram.
  const freeTextDead = await db.prepare(
    `INSERT INTO delivery_outbox
       (event_type, recipient_participant_id, idempotency_key, status,
        attempts, terminal_reason, last_error)
     VALUES ('mention', 'duet', 'alert-whitelist-test', 'dead', 3,
             'operator free text reason', 'sensitive free text detail')
     RETURNING id`,
  ).first();
  await claim("duet");
  const whitelistAlert = await db.prepare(
    "SELECT * FROM delivery_alerts WHERE delivery_id = ?",
  ).bind(freeTextDead.id).first();
  assert.equal(whitelistAlert.reason_code, "dead_letter",
    "non-whitelisted terminal reasons map to the generic alert code");
  let whitelistSent = null;
  for (let i = 0; i < 30 && !whitelistSent; i++) {
    whitelistSent = (await db.prepare(
      "SELECT * FROM delivery_alerts WHERE delivery_id = ? AND notification_status = 'sent'",
    ).bind(freeTextDead.id).first()) ?? null;
    if (!whitelistSent) await sleep(100);
  }
  assert.ok(whitelistSent, "whitelisted alert notification sent");
  const whitelistTelegram = telegramCalls.filter(c => c.text.includes("Delivery #" + freeTextDead.id));
  assert.equal(whitelistTelegram.length, 1);
  assert.ok(!whitelistTelegram[0].text.includes("free text"),
    "alert never carries free-text errors");
  console.log("alert reason whitelist OK");

  // dispatcher_enabled=0 blocks external alert sends: the durable
  // record is written and stays pending, and the send happens
  // only after activation.
  await flag("dispatcher_enabled", 0);
  const gatedDead = await db.prepare(
    `INSERT INTO delivery_outbox
       (event_type, recipient_participant_id, idempotency_key, status,
        attempts, terminal_reason)
     VALUES ('mention', 'duet', 'alert-flag-gate-test', 'dead', 10,
             'attempts_exhausted')
     RETURNING id`,
  ).first();
  assert.deepEqual(await claim("duet"), [], "flag off claims nothing");
  await sleep(300);
  const gatedAlert = await db.prepare(
    "SELECT * FROM delivery_alerts WHERE delivery_id = ?",
  ).bind(gatedDead.id).first();
  assert.ok(gatedAlert, "alert record is durable while the flag is off");
  assert.equal(gatedAlert.notification_status, "pending",
    "no external send while dispatcher_enabled is 0");
  assert.equal(
    telegramCalls.filter(c => c.text.includes("Delivery #" + gatedDead.id)).length, 0);
  await flag("dispatcher_enabled", 1);
  await claim("duet");
  let gatedSent = null;
  for (let i = 0; i < 30 && !gatedSent; i++) {
    gatedSent = (await db.prepare(
      "SELECT * FROM delivery_alerts WHERE delivery_id = ? AND notification_status = 'sent'",
    ).bind(gatedDead.id).first()) ?? null;
    if (!gatedSent) await sleep(100);
  }
  assert.ok(gatedSent, "alert sends after activation");
  console.log("alert send flag gate OK");

  // Alert claim safety: an unknown outcome (HTTP 5xx) is never
  // auto-resent, a definite rejection backs off before retry,
  // and a stale sending claim becomes unknown instead of being
  // reclaimed for a duplicate send.
  const insertDead = async key => (await db.prepare(
    `INSERT INTO delivery_outbox
       (event_type, recipient_participant_id, idempotency_key, status,
        attempts, terminal_reason)
     VALUES ('mention', 'duet', ?, 'dead', 10, 'attempts_exhausted')
     RETURNING id`,
  ).bind(key).first()).id;
  const waitAlertStatus = async (deliveryId, status) => {
    for (let i = 0; i < 30; i++) {
      const row = await db.prepare(
        "SELECT * FROM delivery_alerts WHERE delivery_id = ?",
      ).bind(deliveryId).first();
      if (row?.notification_status === status) return row;
      await sleep(100);
    }
    return null;
  };
  telegramMode = "http500";
  const alertUnknownDeadId = await insertDead("alert-unknown-test");
  await claim("duet");
  const unknownAlert = await waitAlertStatus(alertUnknownDeadId, "unknown");
  assert.ok(unknownAlert, "HTTP 5xx outcome is recorded unknown");
  assert.equal(unknownAlert.last_notification_error, "telegram_http_500");
  telegramMode = "ok";
  await claim("duet");
  await sleep(300);
  assert.equal(
    telegramCalls.filter(c => c.text.includes("Delivery #" + alertUnknownDeadId)).length, 1,
    "unknown alerts are never auto-resent");
  assert.equal((await db.prepare(
    "SELECT notification_status FROM delivery_alerts WHERE delivery_id = ?",
  ).bind(alertUnknownDeadId).first()).notification_status, "unknown");

  telegramMode = "okfalse";
  const rejectedDeadId = await insertDead("alert-rejected-test");
  await claim("duet");
  const rejectedAlert = await waitAlertStatus(rejectedDeadId, "failed");
  assert.ok(rejectedAlert, "parsed ok:false is a definite failure");
  assert.equal(rejectedAlert.last_notification_error, "telegram_rejected_400");
  assert.ok(rejectedAlert.next_notification_at > new Date().toISOString(),
    "definite failure schedules a backoff");
  telegramMode = "ok";
  await claim("duet");
  await sleep(300);
  assert.equal(
    telegramCalls.filter(c => c.text.includes("Delivery #" + rejectedDeadId)).length, 1,
    "backoff blocks an immediate retry");
  await db.prepare(
    "UPDATE delivery_alerts SET next_notification_at = '2000-01-01T00:00:00.000Z' WHERE delivery_id = ?",
  ).bind(rejectedDeadId).run();
  await claim("duet");
  assert.ok(await waitAlertStatus(rejectedDeadId, "sent"),
    "retry after backoff sends");

  const staleDeadId = await insertDead("alert-stale-claim-test");
  await db.prepare(
    `INSERT INTO delivery_alerts
       (delivery_id, recovery_generation, reason_code, attempts,
        notification_status, notification_attempts, claim_fence, updated_at)
     VALUES (?, 0, 'attempts_exhausted', 10, 'sending', 1, 'stale-fence',
             '2000-01-01T00:00:00.000Z')`,
  ).bind(staleDeadId).run();
  await claim("duet");
  const staleAlert = await waitAlertStatus(staleDeadId, "unknown");
  assert.ok(staleAlert, "stale sending claim becomes unknown, not a resend");
  assert.equal(staleAlert.claim_fence, null);
  assert.equal(
    telegramCalls.filter(c => c.text.includes("Delivery #" + staleDeadId)).length, 0,
    "stale claim is never resent");

  // Exhausted definite failures are operator-visible as such.
  await db.prepare(
    `INSERT INTO delivery_alerts
       (delivery_id, recovery_generation, reason_code, attempts,
        notification_status, notification_attempts, last_notification_error)
     VALUES (?, 9, 'attempts_exhausted', 10, 'failed', 3, 'telegram_rejected_400')`,
  ).bind(gatedDead.id).run();
  const operatorView = (await api("user", "deliveries/alerts")).alerts;
  const exhausted = operatorView.find(a => a.deliveryId === gatedDead.id && a.recoveryGeneration === 9);
  assert.equal(exhausted.notificationExhausted, true);
  assert.equal(exhausted.lastNotificationError, "telegram_rejected_400");
  const unknownView = operatorView.find(a => a.deliveryId === alertUnknownDeadId);
  assert.equal(unknownView.notificationStatus, "unknown");
  console.log("alert claim fence / unknown / backoff OK");

  // Unknown-alert operator confirmation (#33): an unknown row
  // never transitions on its own; only the reviewed operator
  // action resolves it, with actor, reason and audit recorded.
  const alertIdOf = async deliveryId => (await db.prepare(
    "SELECT id FROM delivery_alerts WHERE delivery_id = ?",
  ).bind(deliveryId).first()).id;
  const staleAlertId = await alertIdOf(staleDeadId);
  const unknownAlertId = await alertIdOf(alertUnknownDeadId);
  await api("muse", "deliveries/alerts/" + staleAlertId + "/resolve-unknown", {
    reviewed: true, resolution: "confirmed_sent",
    reason: "운영자 확인", recovery_request_id: "resolve-unknown-1",
  }, 403);
  await api("user", "deliveries/alerts/" + staleAlertId + "/resolve-unknown", {
    resolution: "confirmed_sent",
    reason: "검수 표시 없음", recovery_request_id: "resolve-unknown-1",
  }, 400);
  await api("user", "deliveries/alerts/" + staleAlertId + "/resolve-unknown", {
    reviewed: true, resolution: "resend_anyway",
    reason: "잘못된 확정 종류", recovery_request_id: "resolve-unknown-1",
  }, 400);
  const confirmed = await api(
    "user", "deliveries/alerts/" + staleAlertId + "/resolve-unknown", {
      reviewed: true, resolution: "confirmed_sent",
      reason: "Telegram 수신 직접 확인", recovery_request_id: "resolve-unknown-1",
    });
  assert.equal(confirmed.resolution, "confirmed_sent");
  assert.equal(confirmed.duplicatePossibility, false);
  assert.equal(confirmed.alert.notificationStatus, "sent");
  assert.equal(confirmed.alert.resolution, "confirmed_sent");
  const confirmedAudit = await db.prepare(
    "SELECT * FROM delivery_recovery_audit WHERE recovery_request_id = ?",
  ).bind("resolve-unknown-1").first();
  assert.equal(confirmedAudit.actor_participant_id, "user");
  assert.equal(confirmedAudit.reason, "Telegram 수신 직접 확인");
  assert.equal(confirmedAudit.previous_status, "alert_unknown");
  assert.equal(confirmedAudit.previous_terminal_reason, "confirmed_sent");
  assert.equal(confirmedAudit.delivery_id, staleDeadId);
  const confirmedReplay = await api(
    "user", "deliveries/alerts/" + staleAlertId + "/resolve-unknown", {
      reviewed: true, resolution: "confirmed_sent",
      reason: "Telegram 수신 직접 확인", recovery_request_id: "resolve-unknown-1",
    });
  assert.equal(confirmedReplay.alert.notificationStatus, "sent",
    "replaying the same resolution request converges");
  await api("user", "deliveries/alerts/" + staleAlertId + "/resolve-unknown", {
    reviewed: true, resolution: "confirmed_sent",
    reason: "다른 사유로 재사용", recovery_request_id: "resolve-unknown-1",
  }, 409);
  await api("user", "deliveries/alerts/" + staleAlertId + "/resolve-unknown", {
    reviewed: true, resolution: "approved_resend",
    reason: "이미 확정된 알림", recovery_request_id: "resolve-unknown-2",
  }, 409);
  assert.equal(
    telegramCalls.filter(c => c.text.includes("Delivery #" + staleDeadId)).length, 0,
    "confirmed-sent resolution never sends");

  // Approved resend records the duplicate possibility explicitly
  // and grants exactly one further send under the normal rules.
  const resent = await api(
    "user", "deliveries/alerts/" + unknownAlertId + "/resolve-unknown", {
      reviewed: true, resolution: "approved_resend",
      reason: "중복 가능성 감수하고 재발송", recovery_request_id: "resolve-unknown-3",
    });
  assert.equal(resent.resolution, "approved_resend");
  assert.equal(resent.duplicatePossibility, true,
    "resend approval states the duplicate possibility");
  assert.equal(resent.alert.notificationStatus, "pending");
  assert.equal(resent.alert.resolution, "approved_resend");
  const resendAudit = await db.prepare(
    "SELECT * FROM delivery_recovery_audit WHERE recovery_request_id = ?",
  ).bind("resolve-unknown-3").first();
  assert.equal(resendAudit.previous_terminal_reason, "approved_resend");
  assert.equal(resendAudit.actor_participant_id, "user");
  await claim("duet");
  assert.ok(await waitAlertStatus(alertUnknownDeadId, "sent"),
    "approved resend sends once under the claim rules");
  assert.equal(
    telegramCalls.filter(c => c.text.includes("Delivery #" + alertUnknownDeadId)).length, 2,
    "original unknown send plus the one approved resend");
  console.log("unknown alert operator confirmation OK");

  // Accumulated-send policy (#33): stale accumulated alerts
  // expire into the operator-visible summary state instead of
  // bursting out at activation; fresh alerts still send.
  const staleAccumDeadId = await insertDead("alert-stale-accumulated-test");
  await db.prepare(
    `INSERT INTO delivery_alerts
       (delivery_id, recovery_generation, reason_code, attempts,
        notification_status, notification_attempts, created_at, updated_at)
     VALUES (?, 0, 'attempts_exhausted', 10, 'pending', 0,
             strftime('%Y-%m-%dT%H:%M:%fZ','now','-8 days'),
             strftime('%Y-%m-%dT%H:%M:%fZ','now','-8 days'))`,
  ).bind(staleAccumDeadId).run();
  await claim("duet");
  const expiredAlert = await waitAlertStatus(staleAccumDeadId, "failed");
  assert.ok(expiredAlert, "stale accumulated alert expires unsent");
  assert.equal(expiredAlert.last_notification_error, "expired_stale_accumulated");
  assert.equal(
    telegramCalls.filter(c => c.text.includes("Delivery #" + staleAccumDeadId)).length, 0,
    "expired accumulated alert never sends");
  const expiredView = (await api("user", "deliveries/alerts")).alerts
    .find(a => a.deliveryId === staleAccumDeadId);
  assert.equal(expiredView.notificationExpired, true);
  assert.equal(expiredView.notificationExhausted, true);
  const freshDeadId = await insertDead("alert-fresh-after-expiry-test");
  await claim("duet");
  assert.ok(await waitAlertStatus(freshDeadId, "sent"),
    "fresh alerts still send under the cap after the expiry sweep");
  assert.equal(
    telegramCalls.filter(c => c.text.includes("Delivery #" + freshDeadId)).length, 1);

  // A newer claim is never overwritten by an older sender: a
  // sending row holding a live fence survives send passes
  // untouched (the fenced completion UPDATE matches 0 rows for
  // any superseded fence and only logs).
  const fencedDeadId = await insertDead("alert-live-fence-test");
  await db.prepare(
    `INSERT INTO delivery_alerts
       (delivery_id, recovery_generation, reason_code, attempts,
        notification_status, notification_attempts, claim_fence)
     VALUES (?, 0, 'attempts_exhausted', 10, 'sending', 1, 'newer-fence')`,
  ).bind(fencedDeadId).run();
  await claim("duet");
  await sleep(300);
  const fencedAlert = await db.prepare(
    "SELECT * FROM delivery_alerts WHERE delivery_id = ?",
  ).bind(fencedDeadId).first();
  assert.equal(fencedAlert.notification_status, "sending");
  assert.equal(fencedAlert.claim_fence, "newer-fence",
    "live claim fence is never overwritten");
  assert.equal(
    telegramCalls.filter(c => c.text.includes("Delivery #" + fencedDeadId)).length, 0);
  console.log("accumulated-send expiry / live fence OK");

  // Resend budget (#218): each approval persists exactly one
  // send attempt (attempts pinned to cap-1 before any claim),
  // consumed whatever the outcome. A definite failure does not
  // restore the budget or auto-retry.
  telegramMode = "http500";
  const budgetFailDeadId = await insertDead("alert-resend-budget-fail-test");
  await claim("duet");
  const budgetFailUnknown = await waitAlertStatus(budgetFailDeadId, "unknown");
  assert.equal(budgetFailUnknown.notification_attempts, 1);
  const budgetFailApproved = await api(
    "user", "deliveries/alerts/" + budgetFailUnknown.id + "/resolve-unknown", {
      reviewed: true, resolution: "approved_resend",
      reason: "예산 소비 실패 케이스", recovery_request_id: "resolve-budget-fail-1",
    });
  assert.equal(budgetFailApproved.alert.notificationAttempts, 2,
    "approval pins attempts to cap-1: a one-send budget");
  telegramMode = "okfalse";
  await claim("duet");
  const budgetFailDone = await waitAlertStatus(budgetFailDeadId, "failed");
  assert.equal(budgetFailDone.notification_attempts, 3,
    "the approved send consumed the budget by reaching the cap");
  await db.prepare(
    "UPDATE delivery_alerts SET next_notification_at = '2000-01-01T00:00:00.000Z' WHERE delivery_id = ?",
  ).bind(budgetFailDeadId).run();
  telegramMode = "ok";
  await claim("duet");
  await sleep(300);
  assert.equal(
    telegramCalls.filter(c => c.text.includes("Delivery #" + budgetFailDeadId)).length, 2,
    "definite failure of an approved resend never auto-retries");
  assert.equal((await db.prepare(
    "SELECT notification_status FROM delivery_alerts WHERE delivery_id = ?",
  ).bind(budgetFailDeadId).first()).notification_status, "failed");

  // A timeout/unknown outcome likewise consumes the budget; a
  // further send needs a fresh unknown plus a fresh approval,
  // and that approval again grants exactly one attempt.
  telegramMode = "http500";
  const budgetUnknownDeadId = await insertDead("alert-resend-budget-unknown-test");
  await claim("duet");
  const budgetUnknown1 = await waitAlertStatus(budgetUnknownDeadId, "unknown");
  await api(
    "user", "deliveries/alerts/" + budgetUnknown1.id + "/resolve-unknown", {
      reviewed: true, resolution: "approved_resend",
      reason: "예산 소비 타임아웃 케이스", recovery_request_id: "resolve-budget-unknown-1",
    });
  telegramMode = "drop";
  await claim("duet");
  const budgetUnknown2 = await waitAlertStatus(budgetUnknownDeadId, "unknown");
  assert.equal(budgetUnknown2.notification_attempts, 3,
    "unknown outcome consumed the one-send budget");
  telegramMode = "ok";
  await claim("duet");
  await sleep(300);
  assert.equal(
    telegramCalls.filter(c => c.text.includes("Delivery #" + budgetUnknownDeadId)).length, 2,
    "no automatic retry after an unknown approved resend");
  const budgetReapproved = await api(
    "user", "deliveries/alerts/" + budgetUnknown2.id + "/resolve-unknown", {
      reviewed: true, resolution: "approved_resend",
      reason: "새 unknown에 대한 새 승인", recovery_request_id: "resolve-budget-unknown-2",
    });
  assert.equal(budgetReapproved.alert.notificationAttempts, 2,
    "a fresh approval re-pins the one-send budget");
  await claim("duet");
  assert.ok(await waitAlertStatus(budgetUnknownDeadId, "sent"));
  assert.equal(
    telegramCalls.filter(c => c.text.includes("Delivery #" + budgetUnknownDeadId)).length, 3,
    "original send plus one send per approval, never more");

  // Replay identity is exact: the same request id against a
  // different recovery generation of the same delivery is a
  // 409 conflict, not a replay, and changes nothing.
  await db.prepare(
    `INSERT INTO delivery_alerts
       (delivery_id, recovery_generation, reason_code, attempts,
        notification_status, notification_attempts, last_notification_error)
     VALUES (?, 7, 'attempts_exhausted', 10, 'unknown', 1, 'send_outcome_unknown')`,
  ).bind(budgetUnknownDeadId).run();
  const otherGenAlert = await db.prepare(
    "SELECT * FROM delivery_alerts WHERE delivery_id = ? AND recovery_generation = 7",
  ).bind(budgetUnknownDeadId).first();
  await api(
    "user", "deliveries/alerts/" + otherGenAlert.id + "/resolve-unknown", {
      reviewed: true, resolution: "approved_resend",
      reason: "새 unknown에 대한 새 승인", recovery_request_id: "resolve-budget-unknown-2",
    }, 409);
  assert.equal((await db.prepare(
    "SELECT notification_status FROM delivery_alerts WHERE id = ?",
  ).bind(otherGenAlert.id).first()).notification_status, "unknown",
    "mismatched replay leaves the other generation untouched");

  // Audit atomicity: a global-key conflict writes neither the
  // transition nor a second audit row.
  const conflictDeadId = await insertDead("alert-audit-conflict-test");
  await db.prepare(
    `INSERT INTO delivery_alerts
       (delivery_id, recovery_generation, reason_code, attempts,
        notification_status, notification_attempts, last_notification_error)
     VALUES (?, 0, 'attempts_exhausted', 10, 'unknown', 1, 'send_outcome_unknown')`,
  ).bind(conflictDeadId).run();
  await db.prepare(
    `INSERT INTO delivery_recovery_audit
       (delivery_id, recovery_request_id, action, actor_participant_id, reason,
        previous_status, previous_terminal_reason, previous_attempts,
        recovery_generation)
     VALUES (?, 'resolve-conflict-1', 'requeue', 'user', '기존 기록',
             'dead', 'attempts_exhausted', 10, 0)`,
  ).bind(budgetFailDeadId).run();
  const conflictAlertId = await alertIdOf(conflictDeadId);
  await api(
    "user", "deliveries/alerts/" + conflictAlertId + "/resolve-unknown", {
      reviewed: true, resolution: "confirmed_sent",
      reason: "충돌 키 재사용", recovery_request_id: "resolve-conflict-1",
    }, 409);
  assert.equal((await db.prepare(
    "SELECT notification_status FROM delivery_alerts WHERE id = ?",
  ).bind(conflictAlertId).first()).notification_status, "unknown",
    "global-key conflict leaves the alert untransitioned");
  assert.equal((await db.prepare(
    "SELECT COUNT(*) AS n FROM delivery_recovery_audit WHERE recovery_request_id = 'resolve-conflict-1'",
  ).first()).n, 1, "global-key conflict adds no audit row");

  // Concurrent approvals: exactly one transition and exactly
  // one audit row, whichever operator request wins; a concurrent
  // replay of the same request converges with one audit row.
  const raceDeadId = await insertDead("alert-audit-race-test");
  await db.prepare(
    `INSERT INTO delivery_alerts
       (delivery_id, recovery_generation, reason_code, attempts,
        notification_status, notification_attempts, last_notification_error)
     VALUES (?, 0, 'attempts_exhausted', 10, 'unknown', 1, 'send_outcome_unknown')`,
  ).bind(raceDeadId).run();
  const raceAlertId = await alertIdOf(raceDeadId);
  const raceResults = await Promise.all([
    request("user", "deliveries/alerts/" + raceAlertId + "/resolve-unknown", {
      reviewed: true, resolution: "confirmed_sent",
      reason: "동시 확정 A", recovery_request_id: "resolve-race-a",
    }),
    request("user", "deliveries/alerts/" + raceAlertId + "/resolve-unknown", {
      reviewed: true, resolution: "confirmed_sent",
      reason: "동시 확정 B", recovery_request_id: "resolve-race-b",
    }),
  ]);
  assert.deepEqual(raceResults.map(r => r.status).sort(), [200, 409],
    "exactly one concurrent approval transitions the alert");
  assert.equal((await db.prepare(
    `SELECT COUNT(*) AS n FROM delivery_recovery_audit
      WHERE delivery_id = ? AND previous_status = 'alert_unknown'`,
  ).bind(raceDeadId).first()).n, 1,
    "exactly one audit row for the winning transition");
  const replayRaceDeadId = await insertDead("alert-audit-replay-race-test");
  await db.prepare(
    `INSERT INTO delivery_alerts
       (delivery_id, recovery_generation, reason_code, attempts,
        notification_status, notification_attempts, last_notification_error)
     VALUES (?, 0, 'attempts_exhausted', 10, 'unknown', 1, 'send_outcome_unknown')`,
  ).bind(replayRaceDeadId).run();
  const replayRaceAlertId = await alertIdOf(replayRaceDeadId);
  const replayPayload = {
    reviewed: true, resolution: "confirmed_sent",
    reason: "동시 재생 확정", recovery_request_id: "resolve-race-same",
  };
  const replayResults = await Promise.all([
    request("user", "deliveries/alerts/" + replayRaceAlertId + "/resolve-unknown", replayPayload),
    request("user", "deliveries/alerts/" + replayRaceAlertId + "/resolve-unknown", replayPayload),
  ]);
  assert.deepEqual(replayResults.map(r => r.status).sort(), [200, 200],
    "concurrent replay of the same request converges");
  assert.equal((await db.prepare(
    `SELECT COUNT(*) AS n FROM delivery_recovery_audit
      WHERE delivery_id = ? AND previous_status = 'alert_unknown'`,
  ).bind(replayRaceDeadId).first()).n, 1,
    "concurrent replay writes exactly one audit row");

  // Resolution responses do not depend on the bounded operator
  // list: an alert older than the newest 200 rows still
  // resolves and returns its own view.
  const buriedDeadId = await insertDead("alert-buried-view-test");
  await db.prepare(
    `INSERT INTO delivery_alerts
       (delivery_id, recovery_generation, reason_code, attempts,
        notification_status, notification_attempts, last_notification_error)
     VALUES (?, 0, 'attempts_exhausted', 10, 'unknown', 1, 'send_outcome_unknown')`,
  ).bind(buriedDeadId).run();
  const buriedAlertId = await alertIdOf(buriedDeadId);
  await db.batch(Array.from({ length: 205 }, (_, i) => db.prepare(
    `INSERT INTO delivery_alerts
       (delivery_id, recovery_generation, reason_code, attempts,
        notification_status, notification_attempts)
     VALUES (?, ?, 'attempts_exhausted', 10, 'sent', 1)`,
  ).bind(buriedDeadId, 100 + i)));
  const buriedResolved = await api(
    "user", "deliveries/alerts/" + buriedAlertId + "/resolve-unknown", {
      reviewed: true, resolution: "confirmed_sent",
      reason: "목록 한계 밖 알림 확정", recovery_request_id: "resolve-buried-1",
    });
  assert.equal(buriedResolved.alert.id, buriedAlertId,
    "alert beyond the list limit resolves with its own view");
  assert.equal(buriedResolved.alert.notificationStatus, "sent");

  // An old approved resend never expires under the 7-day
  // accumulated sweep: approval is fresh operator intent.
  const oldResendDeadId = await insertDead("alert-old-approved-resend-test");
  await db.prepare(
    `INSERT INTO delivery_alerts
       (delivery_id, recovery_generation, reason_code, attempts,
        notification_status, notification_attempts, last_notification_error,
        created_at, updated_at)
     VALUES (?, 0, 'attempts_exhausted', 10, 'unknown', 1,
             'send_outcome_unknown',
             strftime('%Y-%m-%dT%H:%M:%fZ','now','-8 days'),
             strftime('%Y-%m-%dT%H:%M:%fZ','now','-8 days'))`,
  ).bind(oldResendDeadId).run();
  const oldResendAlertId = await alertIdOf(oldResendDeadId);
  await api(
    "user", "deliveries/alerts/" + oldResendAlertId + "/resolve-unknown", {
      reviewed: true, resolution: "approved_resend",
      reason: "오래된 알림 재발송 승인", recovery_request_id: "resolve-old-resend-1",
    });
  telegramMode = "ok";
  await claim("duet");
  assert.ok(await waitAlertStatus(oldResendDeadId, "sent"),
    "old approved resend sends instead of expiring in the sweep");
  assert.equal(
    telegramCalls.filter(c => c.text.includes("Delivery #" + oldResendDeadId)).length, 1);
  console.log("resend budget / audit atomicity / replay identity / alert view OK");

  // Reviewed requeue (#30): operator-only, explicit review, recorded
  // reason and an idempotent recovery request id. The requeue
  // rotates the fence on the next claim and writes one audit entry.
  await api("muse", "deliveries/" + deadId + "/requeue", {
    reviewed: true, reason: "원인 수정 후 재검토", recovery_request_id: "requeue-dead-1",
  }, 403);
  await api("user", "deliveries/" + deadId + "/requeue", {
    reason: "검수 표시 없음", recovery_request_id: "requeue-dead-1",
  }, 400);
  await api("user", "deliveries/" + deadId + "/requeue", {
    reviewed: true, reason: "요청 키 없음",
  }, 400);
  const requeued = await api("user", "deliveries/" + deadId + "/requeue", {
    reviewed: true, reason: "원인 수정 후 재검토", recovery_request_id: "requeue-dead-1",
  });
  assert.equal(requeued.delivery.status, "pending");
  assert.equal(requeued.delivery.attempts, 0);
  assert.equal(requeued.delivery.recoveryGeneration, 1);
  assert.equal(requeued.delivery.requeueCount, 1);
  assert.equal(requeued.delivery.lastRequeuedBy, "user");
  const replayedRequeue = await api("user", "deliveries/" + deadId + "/requeue", {
    reviewed: true, reason: "원인 수정 후 재검토", recovery_request_id: "requeue-dead-1",
  });
  assert.equal(replayedRequeue.delivery.recoveryGeneration, 1,
    "replaying the same recovery request does not requeue twice");
  const auditRows = (await db.prepare(
    "SELECT * FROM delivery_recovery_audit WHERE delivery_id = ?",
  ).bind(deadId).all()).results;
  assert.equal(auditRows.length, 1, "exactly one audit entry per recovery request");
  assert.equal(auditRows[0].actor_participant_id, "user");
  assert.equal(auditRows[0].previous_attempts, 10);
  assert.equal(auditRows[0].previous_terminal_reason, "attempts_exhausted");
  const requeueClaim = await claim("duet");
  assert.equal(requeueClaim.length, 1);
  assert.equal(requeueClaim[0].id, deadId);
  assert.equal(requeueClaim[0].attempts, 1);
  assert.notEqual(requeueClaim[0].attemptFence, lastDeadFence, "requeue rotates the fence");
  await ackWithEvidence("duet", requeueClaim[0]);
  console.log("reviewed requeue with audit and fence rotation OK");

  // Task assignment delivery, then mapping revocation dead-letters the lease.
  await flag("new_assignments_enabled", 1);
  await flag("claim_renewal_enabled", 1);
  await flag("retry_enabled", 1);
  await api("user", "admin/mappings",
    { participant_id: "muse", agent_id: "agent-helper-01", registry_revision: 1 });
  const proposal = await propose("dispatch-task");
  await api("user", "approvals/" + proposal.manifest.approval_ref + "/decision", { decision: "approve" });
  const { task } = await api("user", "tasks", proposal, 201);
  assert.equal(task.status, "pending");
  const taskClaim = await claim("muse", 1);
  const taskDelivery = taskClaim.find(d => d.eventType === "task_assigned");
  assert.ok(taskDelivery, "task_assigned delivery claimed");
  assert.equal(taskDelivery.taskId, "dispatch-task");
  await sleep(1200);
  await api("user", "admin/mappings", { participant_id: "muse", agent_id: null });
  assert.deepEqual((await claim("muse")).filter(d => d.eventType === "task_assigned"), []);
  const deadTask = (await deliveriesOf("user", "dead")).find(d => d.id === taskDelivery.id);
  assert.ok(deadTask, "revoked task delivery dead-lettered");
  assert.equal(deadTask.lastError, "authorization_lost");
  assert.equal((await db.prepare(
    "SELECT COUNT(*) AS n FROM delivery_alerts WHERE delivery_id = ? AND reason_code = 'authorization_lost'",
  ).bind(taskDelivery.id).first()).n, 1, "authorization-loss dead-letter alerts once");
  await api("user", "deliveries/" + taskDelivery.id + "/requeue", {
    reviewed: true, reason: "권한 복구 전 재큐잉 시도", recovery_request_id: "requeue-task-1",
  }, 409);
  // recovery_request_id is a global idempotency key: the key from
  // deadId's requeue cannot be reused on a different delivery.
  await api("user", "deliveries/" + taskDelivery.id + "/requeue", {
    reviewed: true, reason: "원인 수정 후 재검토", recovery_request_id: "requeue-dead-1",
  }, 409);
  console.log("task assignment delivery and authorization-loss dead-letter OK");

  // Task deliveries ACK only with server-verified task evidence:
  // a live claim fence, or a recorded receipt. A model_turn receipt
  // alone is rejected for task_assigned deliveries.
  await api("user", "admin/mappings",
    { participant_id: "muse", agent_id: "agent-helper-01", registry_revision: 1 });
  const proposal2 = await propose("dispatch-task-2");
  await api("user", "approvals/" + proposal2.manifest.approval_ref + "/decision", { decision: "approve" });
  await api("user", "tasks", proposal2, 201);
  const task2Claim = (await claim("muse")).find(d => d.taskId === "dispatch-task-2");
  assert.ok(task2Claim, "second task delivery claimed");
  await ackRaw("muse", task2Claim, {
    attempt_fence: task2Claim.attemptFence,
    execution_evidence: evidenceFor(task2Claim),
  }, 409);
  const { task: claimedTask2 } = await api("muse", "tasks/dispatch-task-2/claim", {
    task_revision: 1, lease_seconds: 300, claim_request_id: "dispatch-test-2",
  });
  const task2Acked = await ackWithEvidence("muse", task2Claim, {
    kind: "task_claim", ref: claimedTask2.claimId,
  });
  assert.equal(task2Acked.delivery.executionEvidence.verification, "server");

  const proposal3 = await propose("dispatch-task-3");
  await api("user", "approvals/" + proposal3.manifest.approval_ref + "/decision", { decision: "approve" });
  await api("user", "tasks", proposal3, 201);
  const task3Claim = (await claim("muse")).find(d => d.taskId === "dispatch-task-3");
  assert.ok(task3Claim, "third task delivery claimed");
  const { task: claimedTask3 } = await api("muse", "tasks/dispatch-task-3/claim", {
    task_revision: 1, lease_seconds: 300, claim_request_id: "dispatch-test-3",
  });
  await api("muse", "tasks/dispatch-task-3/complete", {
    task_revision: 1, claim_id: claimedTask3.claimId,
    receipt_ref: "receipt-dispatch-3", receipt: receipt(proposal3.manifest),
  });
  const task3Acked = await ackWithEvidence("muse", task3Claim, {
    kind: "task_receipt", ref: "receipt-dispatch-3",
  });
  assert.equal(task3Acked.delivery.executionEvidence.verification, "server");
  console.log("task claim/receipt evidence ACK OK");

  // 0028 guardrail: terminalizing a historical task delivery never
  // deletes or completes the task itself; the approved task stays
  // claimable through the task flow.
  const proposalHist = await propose("dispatch-task-hist");
  await api("user", "approvals/" + proposalHist.manifest.approval_ref + "/decision", { decision: "approve" });
  await api("user", "tasks", proposalHist, 201);
  await db.prepare(
    `UPDATE delivery_outbox
        SET status = 'dead', replay_eligible = 0,
            terminal_reason = 'historical_backlog_not_replayed',
            last_error = 'historical_backlog_not_replayed'
      WHERE task_id = 'dispatch-task-hist' AND event_type = 'task_assigned'`,
  ).run();
  assert.deepEqual((await claim("muse")).filter(d => d.taskId === "dispatch-task-hist"), []);
  const { task: histTask } = await api("muse", "tasks/dispatch-task-hist/claim", {
    task_revision: 1, lease_seconds: 300, claim_request_id: "dispatch-test-hist",
  });
  assert.equal(histTask.status, "claimed");
  await api("muse", "tasks/dispatch-task-hist/complete", {
    task_revision: 1, claim_id: histTask.claimId,
    receipt_ref: "receipt-dispatch-hist", receipt: receipt(proposalHist.manifest),
  });
  console.log("historical delivery terminalization leaves tasks claimable OK");

  // MCP parity: claim and ack through MCP tools.
  const client = new Client({ name: "local-dispatch-test", version: "1.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL("http://localhost/mcp"), {
    requestInit: { headers: headers("duet") },
    fetch: (url, init) => mf.dispatchFetch(String(url), init),
  }));
  const { tools } = await client.listTools();
  for (const name of ["claim_deliveries", "ack_delivery", "list_deliveries"]) {
    assert(tools.some(t => t.name === name), "Missing MCP tool " + name);
  }
  assert(!tools.some(t => t.name === "requeue_delivery"),
    "reviewed requeue stays operator-only REST, never an MCP agent tool");
  await send("user", { text: "MCP 확인", mention_ids: ["duet"] });
  const mcpClaim = JSON.parse((await client.callTool({
    name: "claim_deliveries", arguments: {},
  })).content[0].text);
  assert.equal(mcpClaim.deliveries.length, 1);
  const mcpAck = JSON.parse((await client.callTool({
    name: "ack_delivery",
    arguments: {
      delivery_id: mcpClaim.deliveries[0].id,
      attempt_fence: mcpClaim.deliveries[0].attemptFence,
      execution_evidence: evidenceFor(mcpClaim.deliveries[0], "mcp-run"),
    },
  })).content[0].text);
  assert.equal(mcpAck.delivery.status, "acked");
  await client.close();
  console.log("MCP claim/ack parity OK");

  // Rename preserves historical message_mentions; new alias routes to canonical id.
  const preRename = (await send("user", { text: "@muse 이름변경전" })).sent;
  assert.deepEqual(preRename.mentions, ["muse"]);
  const preClaim = await claim("muse");
  assert.equal(preClaim.length, 1);
  await ackWithEvidence("muse", preClaim[0]);

  const renameRes = await mf.dispatchFetch("http://localhost/api/participants/muse", {
    method: "PATCH",
    headers: { ...headers("user"), "content-type": "application/json" },
    body: JSON.stringify({ display_name: "New Agent", aliases: ["new-helper"] }),
  });
  assert.equal(renameRes.status, 200);
  const history = await api("user", "rooms/lobby/messages?since=0&limit=200");
  const historical = history.messages.find(m => m.id === preRename.id);
  assert.deepEqual(historical.mentions, ["muse"]);

  const postRename = (await send("user", { text: "@new-helper 이름변경후" })).sent;
  assert.deepEqual(postRename.mentions, ["muse"]);
  const postClaim = await claim("muse");
  assert.equal(postClaim.length, 1);
  await ackWithEvidence("muse", postClaim[0]);
  console.log("rename historical immutability OK");

  // Soft-deleted participant in mention_ids is unresolved and enqueues nothing.
  await db.prepare("UPDATE participants SET deleted_at = datetime('now') WHERE id = 'agent-b-b'").run();
  const deletedTarget = (await send("user", { text: "삭제참가자", mention_ids: ["agent-b-b", "duet"] })).sent;
  assert.deepEqual(deletedTarget.mentions, ["duet"]);
  assert.deepEqual(deletedTarget.mentionDiagnostics.unresolved, ["agent-b-b"]);
  assert.equal((await outboxRows()).filter(r => r.source_message_id === deletedTarget.id && r.recipient_id === "agent-b-b").length, 0);
  const duetDel = await claim("duet");
  assert.equal(duetDel.length, 1);
  await ackWithEvidence("duet", duetDel[0]);
  console.log("soft-deleted mention_ids rejection OK");

  // Runner fail-closed behavior (#26): a log-only invoke cannot
  // ACK; an evidence-returning invoke ACKs; a lost ACK replays
  // from persisted dedupe evidence without re-executing.
  const runnerFetch = (url, init) => mf.dispatchFetch(String(url), init);
  const runnerStore = new DedupeStore();
  await send("user", { text: "@muse 러너 로그 테스트" });
  const logRunner = createRunner({
    baseUrl: "http://localhost", token: tokens.muse,
    dedupe: runnerStore,
    invoke: async delivery => { console.log(JSON.stringify(delivery)); },
    fetchImpl: runnerFetch,
  });
  const logSummary = await logRunner.pollOnce();
  assert.equal(logSummary.invoked, 0);
  assert.equal(logSummary.unknown, 1, "missing evidence after execution started is unknown, not a plain retry");
  assert.equal(logSummary.failed, 1);
  const logRow = (await deliveriesOf("muse")).find(d => d.status === "pending" && d.lastError?.includes("execution_unknown"));
  assert.ok(logRow, "log-only attempt recorded unknown instead of ACKing");
  assert.ok(logRow.lastError.includes("execution_evidence_missing"));
  await db.prepare("UPDATE delivery_outbox SET next_attempt_at = '2000-01-01T00:00:00.000Z' WHERE id = ?")
    .bind(logRow.id).run();

  let invokeCount = 0;
  let loseAck = true;
  const flakyFetch = async (url, init) => {
    if (loseAck && String(url).endsWith("/ack")) {
      loseAck = false;
      return new Response(JSON.stringify({ error: "lost" }), { status: 503 });
    }
    return runnerFetch(url, init);
  };
  const evidenceRunner = createRunner({
    baseUrl: "http://localhost", token: tokens.muse,
    dedupe: runnerStore,
    // The log-only attempt left this delivery unknown; only an
    // adapter-declared idempotent delivery may execute again.
    isIdempotent: () => true,
    invoke: async () => {
      invokeCount++;
      return { kind: "model_turn", ref: "runner-run-1" };
    },
    fetchImpl: flakyFetch,
  });
  const lostSummary = await evidenceRunner.pollOnce();
  assert.equal(lostSummary.reconciledReinvoked, 1, "unknown delivery re-executes only under the idempotency guarantee");
  assert.equal(lostSummary.invoked, 1, "execution counts even when the ACK is lost");
  assert.equal(lostSummary.ackDeferred, 1, "lost ACK defers instead of failing executed work");
  assert.equal(lostSummary.failed, 0);
  assert.equal(invokeCount, 1);
  const deferredRow = (await deliveriesOf("muse")).find(d => d.id === logRow.id);
  assert.equal(deferredRow.status, "leased", "deferred ACK records no failure");
  assert.equal(deferredRow.attempts, 2, "deferred ACK consumes no extra attempt");
  await db.prepare(
    "UPDATE delivery_outbox SET lease_expires_at = '2000-01-01T00:00:00.000Z', ack_deadline_at = '2000-01-01T00:00:00.000Z' WHERE id = ?",
  ).bind(logRow.id).run();
  const replaySummary = await evidenceRunner.pollOnce();
  assert.equal(replaySummary.deduped, 1);
  assert.equal(invokeCount, 1, "dedupe replay does not re-execute");
  const runnerRow = (await deliveriesOf("muse")).find(d => d.id === logRow.id);
  assert.equal(runnerRow.status, "acked");
  assert.equal(runnerRow.executionEvidence.ref, "runner-run-1");
  console.log("runner log-only block and evidence replay OK");

  // Legacy dedupe key (executed pre-evidence) is unknown like
  // any intent without evidence: without an idempotency
  // guarantee it must not re-execute, because the pre-evidence
  // execution may already have produced external effects.
  const legacyMsg = (await send("user", { text: "@muse 레거시 전환" })).sent;
  const legacyStore = new DedupeStore();
  legacyStore.add("mention:" + legacyMsg.id + ":muse");
  let legacyInvokes = 0;
  const legacyRunner = createRunner({
    baseUrl: "http://localhost", token: tokens.muse,
    dedupe: legacyStore,
    invoke: async () => {
      legacyInvokes++;
      return { kind: "model_turn", ref: "legacy-run-1" };
    },
    fetchImpl: runnerFetch,
  });
  const legacySummary = await legacyRunner.pollOnce();
  assert.equal(legacySummary.unknown, 1, "legacy key without guarantee stays unknown");
  assert.equal(legacySummary.legacyReinvoked, 0);
  assert.equal(legacyInvokes, 0, "legacy key never re-executes by default");
  const legacyRow = (await deliveriesOf("muse")).find(d => d.sourceMessageId === legacyMsg.id);
  assert.equal(legacyRow.status, "pending");
  assert.ok(legacyRow.lastError.includes("execution_unknown"));
  await db.prepare("UPDATE delivery_outbox SET next_attempt_at = '2000-01-01T00:00:00.000Z' WHERE id = ?")
    .bind(legacyRow.id).run();
  const legacyIdempotentRunner = createRunner({
    baseUrl: "http://localhost", token: tokens.muse,
    dedupe: legacyStore,
    isIdempotent: () => true,
    invoke: async () => {
      legacyInvokes++;
      return { kind: "model_turn", ref: "legacy-run-1" };
    },
    fetchImpl: runnerFetch,
  });
  const legacyIdemSummary = await legacyIdempotentRunner.pollOnce();
  assert.equal(legacyIdemSummary.legacyReinvoked, 1);
  assert.equal(legacyIdemSummary.invoked, 1);
  assert.equal(legacyInvokes, 1);
  assert.equal((await deliveriesOf("muse")).find(d => d.id === legacyRow.id).status, "acked");
  console.log("runner legacy dedupe unknown/idempotent transition OK");

  // Intent persistence failure: no durable intent, no execution.
  await send("user", { text: "@muse 인텐트 실패" });
  let intentInvokes = 0;
  const intentRunner = createRunner({
    baseUrl: "http://localhost", token: tokens.muse,
    dedupe: new DedupeStore("/nonexistent-dir-1914/dedupe.json"),
    invoke: async () => {
      intentInvokes++;
      return { kind: "model_turn", ref: "intent-run-1" };
    },
    fetchImpl: runnerFetch,
  });
  const intentSummary = await intentRunner.pollOnce();
  assert.equal(intentSummary.intentFailed, 1);
  assert.equal(intentInvokes, 0, "untracked execution never starts");
  assert.equal(intentSummary.failed, 0);
  const intentRow = (await deliveriesOf("muse")).find(d => d.status === "leased");
  assert.ok(intentRow, "intent-failed delivery stays leased, not failed");
  assert.equal(intentRow.lastError, null);
  await db.prepare("UPDATE delivery_outbox SET status = 'acked' WHERE id = ?").bind(intentRow.id).run();
  console.log("runner intent persistence failure OK");

  // Unknown state: intent persisted, execution crashed after its
  // side effect. Reconciliation finds the posted reply and ACKs
  // with server-verified evidence without re-executing.
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { rmSync } = await import("node:fs");
  const storePath = join(tmpdir(), "duet-dedupe-1914.json");
  rmSync(storePath, { force: true });
  const unknownMsg = (await send("user", { text: "@muse 조정 테스트" })).sent;
  const crashingRunner = createRunner({
    baseUrl: "http://localhost", token: tokens.muse,
    dedupe: new DedupeStore(storePath),
    invoke: async delivery => {
      await send("muse", { text: "조정 답장", reply_to: delivery.sourceMessageId });
      throw new Error("crash after side effect");
    },
    fetchImpl: runnerFetch,
  });
  const crashSummary = await crashingRunner.pollOnce();
  assert.equal(crashSummary.reconciled, 1, "crash after side effect reconciles to the posted reply in the same cycle");
  assert.equal(crashSummary.unknown, 0);
  assert.equal(crashSummary.failed, 0);
  const unknownRow = (await deliveriesOf("muse")).find(d => d.sourceMessageId === unknownMsg.id);
  assert.equal(unknownRow.status, "acked");
  assert.equal(unknownRow.executionEvidence.kind, "message_posted");
  assert.equal(unknownRow.executionEvidence.verification, "server");
  const replyCount = (await db.prepare(
    "SELECT COUNT(*) AS n FROM messages WHERE author_id = 'muse' AND reply_to = ?",
  ).bind(unknownMsg.id).first()).n;
  assert.equal(replyCount, 1, "exactly one side effect across crash and recovery");
  console.log("runner unknown-state reconciliation OK");

  // Unknown with no observable effect: never re-execute by
  // default. An unrelated later message by the recipient is
  // not evidence either; only the idempotency exception may
  // execute again, once, under the same key and budget.
  // Backdate message timestamps so this fast local suite stays
  // under the per-minute send rate limit.
  await db.prepare("UPDATE messages SET created_at = datetime('now', '-120 seconds')").run();
  const reinvokeMsg = (await send("user", { text: "@muse 재실행 조정" })).sent;
  const failingRunner = createRunner({
    baseUrl: "http://localhost", token: tokens.muse,
    dedupe: new DedupeStore(storePath),
    invoke: async () => { throw new Error("crash before side effect"); },
    fetchImpl: runnerFetch,
  });
  const failSummary = await failingRunner.pollOnce();
  assert.equal(failSummary.unknown, 1, "invoke exception is unknown, not a blind retry");
  assert.equal(failSummary.failed, 1);
  const reinvokeRow = (await deliveriesOf("muse")).find(d => d.sourceMessageId === reinvokeMsg.id);
  assert.equal(reinvokeRow.status, "pending");
  assert.ok(reinvokeRow.lastError.includes("execution_unknown"));
  await send("muse", { text: "조정과 무관한 메시지" });
  await db.prepare(
    "UPDATE delivery_outbox SET next_attempt_at = '2000-01-01T00:00:00.000Z' WHERE id = ?",
  ).bind(reinvokeRow.id).run();
  let reinvokeCount = 0;
  const cautiousRunner = createRunner({
    baseUrl: "http://localhost", token: tokens.muse,
    dedupe: new DedupeStore(storePath),
    invoke: async () => {
      reinvokeCount++;
      return { kind: "model_turn", ref: "should-not-run" };
    },
    fetchImpl: runnerFetch,
  });
  const cautiousSummary = await cautiousRunner.pollOnce();
  assert.equal(cautiousSummary.unknown, 1, "unrelated message does not resolve unknown");
  assert.equal(reinvokeCount, 0, "unknown delivery never re-executes by default");
  assert.equal((await deliveriesOf("muse")).find(d => d.id === reinvokeRow.id).status, "pending");
  await db.prepare(
    "UPDATE delivery_outbox SET next_attempt_at = '2000-01-01T00:00:00.000Z' WHERE id = ?",
  ).bind(reinvokeRow.id).run();
  const reinvokingRunner = createRunner({
    baseUrl: "http://localhost", token: tokens.muse,
    dedupe: new DedupeStore(storePath),
    isIdempotent: () => true,
    invoke: async () => {
      reinvokeCount++;
      return { kind: "model_turn", ref: "reinvoke-run-1" };
    },
    fetchImpl: runnerFetch,
  });
  const reinvokeSummary = await reinvokingRunner.pollOnce();
  assert.equal(reinvokeSummary.reconciledReinvoked, 1);
  assert.equal(reinvokeSummary.invoked, 1);
  assert.equal(reinvokeCount, 1);
  assert.equal((await deliveriesOf("muse")).find(d => d.id === reinvokeRow.id).status, "acked");
  console.log("runner unknown-state no-reinvoke/idempotent re-invoke OK");

  // The idempotent re-execution budget is hard: after one
  // re-execution that also ends unknown, later attempts stay
  // unknown without invoking again.
  const budgetMsg = (await send("user", { text: "@muse 재실행 예산" })).sent;
  const budgetInvoke = async () => { throw new Error("always crashes"); };
  const budgetRunner1 = createRunner({
    baseUrl: "http://localhost", token: tokens.muse,
    dedupe: new DedupeStore(storePath), isIdempotent: () => true,
    invoke: budgetInvoke, fetchImpl: runnerFetch,
  });
  assert.equal((await budgetRunner1.pollOnce()).unknown, 1);
  const budgetRow = (await deliveriesOf("muse")).find(d => d.sourceMessageId === budgetMsg.id);
  await db.prepare("UPDATE delivery_outbox SET next_attempt_at = '2000-01-01T00:00:00.000Z' WHERE id = ?")
    .bind(budgetRow.id).run();
  const budgetRunner2 = createRunner({
    baseUrl: "http://localhost", token: tokens.muse,
    dedupe: new DedupeStore(storePath), isIdempotent: () => true,
    invoke: budgetInvoke, fetchImpl: runnerFetch,
  });
  const budgetSummary2 = await budgetRunner2.pollOnce();
  assert.equal(budgetSummary2.reconciledReinvoked, 1, "the single budgeted re-execution runs");
  assert.equal(budgetSummary2.unknown, 1);
  await db.prepare("UPDATE delivery_outbox SET next_attempt_at = '2000-01-01T00:00:00.000Z' WHERE id = ?")
    .bind(budgetRow.id).run();
  let budgetInvokes = 0;
  const budgetRunner3 = createRunner({
    baseUrl: "http://localhost", token: tokens.muse,
    dedupe: new DedupeStore(storePath), isIdempotent: () => true,
    invoke: async () => {
      budgetInvokes++;
      return { kind: "model_turn", ref: "over-budget" };
    },
    fetchImpl: runnerFetch,
  });
  const budgetSummary3 = await budgetRunner3.pollOnce();
  assert.equal(budgetSummary3.unknown, 1, "exhausted budget stays unknown");
  assert.equal(budgetSummary3.reconciledReinvoked, 0);
  assert.equal(budgetInvokes, 0, "budget cap blocks further re-execution");
  assert.equal((await deliveriesOf("muse")).find(d => d.id === budgetRow.id).status, "pending");
  rmSync(storePath, { force: true });
  console.log("runner idempotent re-execution budget OK");

  // The idempotent exception rests on downstream dedupe by the
  // delivery idempotency key: the re-execution presents the
  // same key, so a key-deduping downstream applies its effect
  // exactly once even though invoke() ran twice.
  await db.prepare("UPDATE messages SET created_at = datetime('now', '-120 seconds')").run();
  const dedupeMsg = (await send("user", { text: "@muse 하위 중복제거" })).sent;
  const downstream = new Map();
  const seenKeys = [];
  const downstreamInvoke = async delivery => {
    seenKeys.push(delivery.idempotencyKey);
    if (!downstream.has(delivery.idempotencyKey)) {
      downstream.set(delivery.idempotencyKey, 1);
      throw new Error("crash after downstream effect");
    }
    return { kind: "model_turn", ref: "downstream-deduped" };
  };
  const dedupeStore = new DedupeStore();
  const dedupeRunner1 = createRunner({
    baseUrl: "http://localhost", token: tokens.muse,
    dedupe: dedupeStore, isIdempotent: () => true,
    invoke: downstreamInvoke, fetchImpl: runnerFetch,
  });
  assert.equal((await dedupeRunner1.pollOnce()).unknown, 1);
  const dedupeRow = (await deliveriesOf("muse")).find(d => d.sourceMessageId === dedupeMsg.id);
  await db.prepare("UPDATE delivery_outbox SET next_attempt_at = '2000-01-01T00:00:00.000Z' WHERE id = ?")
    .bind(dedupeRow.id).run();
  const dedupeRunner2 = createRunner({
    baseUrl: "http://localhost", token: tokens.muse,
    dedupe: dedupeStore, isIdempotent: () => true,
    invoke: downstreamInvoke, fetchImpl: runnerFetch,
  });
  const dedupeSummary = await dedupeRunner2.pollOnce();
  assert.equal(dedupeSummary.reconciledReinvoked, 1);
  assert.equal(dedupeSummary.invoked, 1);
  assert.equal(seenKeys.length, 2, "invoke ran twice across the unknown boundary");
  assert.equal(seenKeys[0], seenKeys[1], "re-execution reuses the same idempotency key");
  assert.equal(downstream.size, 1, "downstream effect applied exactly once");
  assert.equal((await deliveriesOf("muse")).find(d => d.id === dedupeRow.id).status, "acked");
  console.log("runner idempotent downstream dedupe OK");

  // Reviewed requeue of an unknown-terminal delivery (#30): the
  // server-side execution_unknown marker survives the requeue, so
  // a fresh runner with no local intent still reconciles and does
  // not re-execute without the idempotency guarantee.
  await db.prepare("UPDATE delivery_outbox SET next_attempt_at = '2999-01-01T00:00:00.000Z' WHERE id = ?")
    .bind(budgetRow.id).run();
  await db.prepare("UPDATE messages SET created_at = datetime('now', '-120 seconds')").run();
  const unknownRequeueMsg = (await send("user", { text: "@muse unknown 재큐잉" })).sent;
  let unknownDeadId = null;
  for (let i = 0; i < 10; i++) {
    const batch = await claim("muse");
    assert.equal(batch.length, 1, "unknown attempt " + (i + 1));
    unknownDeadId = batch[0].id;
    const failed = await api("muse", "deliveries/" + unknownDeadId + "/fail", {
      error: "execution_unknown: synthetic partial execution",
      attempt_fence: batch[0].attemptFence,
    });
    if (i < 9) {
      assert.equal(failed.delivery.status, "pending");
      assert.equal(failed.delivery.executionUnknown, true);
      await db.prepare("UPDATE delivery_outbox SET next_attempt_at = '2000-01-01T00:00:00.000Z' WHERE id = ?")
        .bind(unknownDeadId).run();
    } else {
      assert.equal(failed.delivery.status, "dead");
      assert.equal(failed.delivery.executionUnknown, true);
    }
  }
  assert.equal((await db.prepare(
    "SELECT COUNT(*) AS n FROM delivery_alerts WHERE delivery_id = ?",
  ).bind(unknownDeadId).first()).n, 1, "unknown dead-letter alerts once");
  const unknownRequeued = await api("user", "deliveries/" + unknownDeadId + "/requeue", {
    reviewed: true, reason: "unknown 검수 후 조정 경로로 재큐잉",
    recovery_request_id: "requeue-unknown-1",
  });
  assert.equal(unknownRequeued.delivery.status, "pending");
  assert.equal(unknownRequeued.delivery.executionUnknown, true,
    "requeue never clears the unknown marker");
  let unknownInvokes = 0;
  const freshStore = new DedupeStore();
  const cautiousFreshRunner = createRunner({
    baseUrl: "http://localhost", token: tokens.muse,
    dedupe: freshStore,
    invoke: async () => {
      unknownInvokes++;
      return { kind: "model_turn", ref: "must-not-run" };
    },
    fetchImpl: runnerFetch,
  });
  const cautiousFreshSummary = await cautiousFreshRunner.pollOnce();
  assert.equal(cautiousFreshSummary.unknown, 1,
    "server-marked unknown reconciles on a fresh runner");
  assert.equal(unknownInvokes, 0, "requeued unknown never re-executes by default");
  const unknownPending = (await deliveriesOf("muse")).find(d => d.id === unknownDeadId);
  assert.equal(unknownPending.status, "pending");
  assert.equal(unknownPending.executionUnknown, true);
  await db.prepare("UPDATE delivery_outbox SET next_attempt_at = '2000-01-01T00:00:00.000Z' WHERE id = ?")
    .bind(unknownDeadId).run();
  const idempotentFreshRunner = createRunner({
    baseUrl: "http://localhost", token: tokens.muse,
    dedupe: freshStore, isIdempotent: () => true,
    invoke: async () => {
      unknownInvokes++;
      return { kind: "model_turn", ref: "unknown-requeue-run" };
    },
    fetchImpl: runnerFetch,
  });
  const idempotentFreshSummary = await idempotentFreshRunner.pollOnce();
  assert.equal(idempotentFreshSummary.reconciledReinvoked, 1,
    "idempotency guarantee is the only re-execution path after requeue");
  assert.equal(unknownInvokes, 1);
  assert.equal((await deliveriesOf("muse")).find(d => d.id === unknownDeadId).status, "acked");
  console.log("reviewed requeue preserves unknown no-reexecute rule OK");

  // Duplicate-execution prevention (#30): one deterministic work
  // key per unit of work; an existing open claim (issue or PR) is
  // reused instead of creating a duplicate. The closed duplicate
  // issue #31 beside canonical #30 is the motivating race.
  const key = workKeyFor("issue-30", "deadletter-recovery");
  assert.equal(key, "office:issue-30:deadletter-recovery");
  assert.equal(workBranchFor("deadletter-recovery"), "agent-02/deadletter-recovery");
  const claimItems = [
    { number: 31, state: "closed", title: "Dispatcher pre-activation [work:" + key + "]" },
    { number: 30, state: "open", title: "dispatcher 활성화 전 필수 선행 [work:" + key + "]" },
    { number: 32, state: "open", title: "unrelated", headRef: "agent-02/deadletter-recovery" },
  ];
  assert.equal(existingWorkClaim(claimItems, key).number, 30,
    "open canonical claim wins over the closed duplicate");
  assert.equal(existingWorkClaim([claimItems[2]], key).number, 32,
    "the deterministic claim branch is itself the single-owner claim");
  assert.equal(existingWorkClaim([claimItems[0]], key), null,
    "a closed duplicate alone is not an open claim");
  console.log("duplicate work-key claim prevention OK");

  console.log("dispatch tests passed");
} finally {
  await mf.dispose();
}
