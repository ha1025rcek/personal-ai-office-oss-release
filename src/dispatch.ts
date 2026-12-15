/**
 * Durable delivery outbox and dispatcher.
 *
 * Events that should wake a participant (a resolved @mention, a reply
 * to their message, a task assignment) are recorded in
 * `delivery_outbox` in the same D1 batch as the write that creates
 * them, so a committed message can never lose its delivery record.
 * The dispatcher then claims pending deliveries under a lease and
 * hands them to a transport. Delivery is not execution: every claim
 * carries a fresh attempt fence, and an ACK is accepted only for the
 * current, unexpired attempt with execution evidence (a server-
 * verifiable task claim/receipt or posted message, or a structured
 * provider run receipt). A log line or transport handoff can never
 * ACK. Task completion still flows through the claim/receipt path
 * in tasks.ts. Delivered-but-unconfirmed rows recover with fence
 * rotation instead of stalling, and pre-0028 backlog rows are
 * terminal history, never bulk-replayed. A dead-letter writes one
 * minimal-metadata alert record per recovery generation; recovery
 * from `dead` is an explicit operator-reviewed requeue with an
 * audit entry, never an automatic revival. Execution-unknown
 * outcomes are stored server-side so a requeued unknown delivery
 * still reconciles instead of becoming a fresh execution.
 *
 * Everything is gated by the `dispatcher_enabled` flag (default 0)
 * re-checked inside each UPDATE predicate, mirroring tasks.ts. With
 * the flag off, rows accumulate as `pending` and polling via
 * GET /api/rooms/:id/sync remains the source of truth.
 */
import { RoomError } from "./errors.js";
import { BOUND, currentAuthorization, enabled } from "./tasks.js";
import type { Env, Participant } from "./types.js";

export type DeliveryEventType = "mention" | "reply" | "task_assigned";
export type DeliveryStatus = "pending" | "leased" | "delivered" | "acked" | "dead";

/** Delivery attempts before a row dead-letters. Mirrors task max_retries cap. */
export const MAX_DELIVERY_ATTEMPTS = 10;

const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";

export interface OutboxRow {
  id: number;
  event_type: DeliveryEventType;
  room_id: string | null;
  source_message_id: number | null;
  task_id: string | null;
  task_revision: number | null;
  recipient_participant_id: string;
  idempotency_key: string;
  status: DeliveryStatus;
  lease_owner: string | null;
  lease_expires_at: string | null;
  attempts: number;
  next_attempt_at: string;
  last_error: string | null;
  delivered_at: string | null;
  acked_at: string | null;
  attempt_fence: string | null;
  attempt_started_at: string | null;
  ack_deadline_at: string | null;
  execution_evidence: string | null;
  acked_attempt_fence: string | null;
  terminal_reason: string | null;
  replay_eligible: number;
  recovery_generation: number;
  requeue_count: number;
  execution_unknown: number;
  last_requeued_at: string | null;
  last_requeued_by: string | null;
  last_requeue_reason: string | null;
  last_recovery_request_id: string | null;
  created_at: string;
  updated_at: string;
}

export type ExecutionEvidenceKind =
  | "model_turn" | "task_claim" | "task_receipt" | "message_posted" | "tool_result";

export interface ExecutionEvidence {
  kind: ExecutionEvidenceKind;
  ref: string;
  startedAt?: string;
  completedAt?: string;
  /** "server" when the Office verified the reference; "runner_receipt" for a structured provider run record. */
  verification: "server" | "runner_receipt";
}

function parseEvidence(raw: string | null): ExecutionEvidence | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as ExecutionEvidence;
  } catch {
    return null;
  }
}

/**
 * The attempt fence is returned only to the claimer (and the
 * transport payload it hands to the recipient). List views redact
 * it so a stale process cannot fetch the current fence and ACK an
 * attempt it did not execute.
 */
function deliveryView(r: OutboxRow, includeFence = false) {
  return {
    id: r.id,
    eventType: r.event_type,
    roomId: r.room_id,
    sourceMessageId: r.source_message_id,
    taskId: r.task_id,
    taskRevision: r.task_revision,
    recipientParticipantId: r.recipient_participant_id,
    idempotencyKey: r.idempotency_key,
    status: r.status,
    leaseOwner: r.lease_owner,
    leaseExpiresAt: r.lease_expires_at,
    attempts: r.attempts,
    nextAttemptAt: r.next_attempt_at,
    lastError: r.last_error,
    deliveredAt: r.delivered_at,
    ackedAt: r.acked_at,
    attemptFence: includeFence ? r.attempt_fence : null,
    attemptStartedAt: r.attempt_started_at,
    ackDeadlineAt: r.ack_deadline_at,
    executionEvidence: parseEvidence(r.execution_evidence),
    terminalReason: r.terminal_reason,
    replayEligible: r.replay_eligible === 1,
    recoveryGeneration: r.recovery_generation,
    requeueCount: r.requeue_count,
    executionUnknown: r.execution_unknown === 1,
    lastRequeuedAt: r.last_requeued_at,
    lastRequeuedBy: r.last_requeued_by,
    lastRequeueReason: r.last_requeue_reason,
    lastRecoveryRequestId: r.last_recovery_request_id,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}
export type Delivery = ReturnType<typeof deliveryView>;

/** Exponential backoff with jitter, capped at one hour. */
export function backoffSeconds(attempts: number, rand: () => number = Math.random): number {
  const base = Math.min(3600, 5 * 2 ** Math.max(0, attempts - 1));
  return Math.round(base * (0.5 + rand() / 2));
}

function leaseSeconds(value: unknown): number {
  const secs = value === undefined ? 300 : value;
  if (typeof secs !== "number" || !Number.isSafeInteger(secs) || secs < 1 || secs > 86400)
    throw new RoomError("lease_seconds must be an integer from 1 through 86400.", 400);
  return secs;
}

function claimLimit(value: unknown): number {
  const limit = value === undefined ? 20 : value;
  if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > 50)
    throw new RoomError("limit must be an integer from 1 through 50.", 400);
  return limit;
}

const EVIDENCE_KINDS: ExecutionEvidenceKind[] =
  ["model_turn", "task_claim", "task_receipt", "message_posted", "tool_result"];

/** The current attempt fence, required on every runner transition. */
function attemptFence(payload: Record<string, unknown>): string {
  const value = payload.attempt_fence ?? payload.attemptFence;
  if (typeof value !== "string" || value !== value.trim() ||
      value.length < 16 || value.length > 128 || /[\x00-\x1f\x7f]/.test(value))
    throw new RoomError(
      "attempt_fence from the current delivery claim is required.", 400, "attempt_fence_required");
  return value;
}

function evidenceTimestamp(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || Number.isNaN(Date.parse(value)))
    throw new RoomError(field + " must be an ISO timestamp.", 400, "execution_evidence_invalid");
  return new Date(value).toISOString();
}

/**
 * Parse the execution evidence an ACK must carry. Log-only and
 * transport-only records are rejected here: an ACK with no evidence,
 * or with evidence that only proves logging/handoff, fails closed.
 */
function executionEvidence(payload: Record<string, unknown>): ExecutionEvidence {
  const raw = payload.execution_evidence ?? payload.executionEvidence;
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new RoomError(
      "execution_evidence is required: an ACK must prove real execution, not logging or transport handoff.",
      400, "execution_evidence_required");
  const record = raw as Record<string, unknown>;
  const kind = record.kind;
  if (typeof kind !== "string" || !(EVIDENCE_KINDS as string[]).includes(kind))
    throw new RoomError(
      "execution_evidence.kind must be one of: " + EVIDENCE_KINDS.join(", ") +
      ". Log-only or transport-only evidence cannot ACK a delivery.",
      400, "execution_evidence_invalid");
  const ref = record.ref;
  if (typeof ref !== "string" || !ref || ref !== ref.trim() || ref.length > 512 ||
      /[\x00-\x1f\x7f]/.test(ref))
    throw new RoomError("execution_evidence.ref is required.", 400, "execution_evidence_invalid");
  const startedAt = evidenceTimestamp(record.started_at ?? record.startedAt, "started_at");
  const completedAt = evidenceTimestamp(record.completed_at ?? record.completedAt, "completed_at");
  if ((kind === "model_turn" || kind === "tool_result") && (!startedAt || !completedAt))
    throw new RoomError(
      "model_turn/tool_result evidence must carry started_at and completed_at.",
      400, "execution_evidence_invalid");
  if (startedAt && completedAt && Date.parse(startedAt) > Date.parse(completedAt))
    throw new RoomError("execution evidence window is inverted.", 400, "execution_evidence_invalid");
  return {
    kind: kind as ExecutionEvidenceKind,
    ref,
    startedAt,
    completedAt,
    verification: "runner_receipt",
  };
}

/**
 * Verify evidence against server state where the Office can. Task
 * deliveries accept only a live task claim fence or a recorded task
 * receipt; message_posted must name the recipient's reply to the
 * delivery's source message (exact correlation). Provider run
 * receipts (model_turn/tool_result) are structured runner records
 * whose window must fall inside the delivery's lifetime; they are
 * stored as runner_receipt, never upgraded to server-verified, and
 * they cannot ACK a task delivery or complete a task.
 */
async function verifyExecutionEvidence(
  env: Env,
  participant: Participant,
  row: OutboxRow,
  evidence: ExecutionEvidence,
): Promise<ExecutionEvidence> {
  const invalid = (message: string) =>
    new RoomError(message, 409, "execution_evidence_invalid");
  if (row.event_type === "task_assigned") {
    if (evidence.kind === "task_claim") {
      const task = await env.DB.prepare(
        `SELECT 1 AS ok FROM tasks
          WHERE task_id = ? AND task_revision = ? AND status = 'claimed'
            AND claim_id = ? AND claimed_by = ? AND lease_expires_at > ${NOW}`,
      ).bind(row.task_id, row.task_revision, evidence.ref, participant.id).first();
      if (!task) throw invalid("task_claim evidence does not match a live claim held by the recipient.");
      return { ...evidence, verification: "server" };
    }
    if (evidence.kind === "task_receipt") {
      const task = await env.DB.prepare(
        `SELECT 1 AS ok FROM tasks
          WHERE task_id = ? AND task_revision = ? AND receipt_ref = ?
            AND claimed_by = ? AND status IN ('completed', 'blocked')
            AND receipt_json IS NOT NULL`,
      ).bind(row.task_id, row.task_revision, evidence.ref, participant.id).first();
      if (!task) throw invalid("task_receipt evidence does not match a recorded receipt by the recipient.");
      return { ...evidence, verification: "server" };
    }
    throw invalid("task_assigned deliveries ACK only with task_claim or task_receipt evidence.");
  }
  if (evidence.kind === "message_posted") {
    const messageId = Number(evidence.ref);
    if (!Number.isSafeInteger(messageId) || messageId <= 0)
      throw invalid("message_posted evidence ref must be a message id.");
    // Exact delivery/source correlation: the evidence message
    // must be the recipient's reply to this delivery's source
    // message, in the same room. Any other later message by the
    // recipient proves nothing about this delivery. Executions
    // that did not post such a reply must ACK with a provider
    // receipt (runner_receipt grade) instead.
    const message = await env.DB.prepare(
      `SELECT 1 AS ok FROM messages
        WHERE id = ? AND author_id = ? AND room_id = ? AND reply_to = ?`,
    ).bind(messageId, participant.id, row.room_id, row.source_message_id ?? -1).first();
    if (!message)
      throw invalid("message_posted evidence must name the recipient's reply to the source message.");
    return { ...evidence, verification: "server" };
  }
  if (evidence.kind === "model_turn" || evidence.kind === "tool_result") {
    const started = Date.parse(evidence.startedAt!);
    const completed = Date.parse(evidence.completedAt!);
    // The window is anchored to the delivery, not the current
    // attempt: a crash between execute and ACK replays the stored
    // evidence on the rotated attempt without re-executing. The
    // server still bounds it on both sides: execution cannot
    // start before the delivery existed (5s clock skew), cannot
    // complete before it existed, cannot lie in the future
    // (5min skew), and cannot span longer than the maximum
    // attempt lease. The receipt stays runner_receipt grade:
    // it ACKs the delivery as the runner's structured claim and
    // never completes a task or upgrades to server-verified.
    const deliveryStart = Date.parse(row.created_at);
    if (!Number.isNaN(deliveryStart) && started < deliveryStart - 5000)
      throw invalid("execution evidence starts before the delivery existed.");
    if (!Number.isNaN(deliveryStart) && completed < deliveryStart - 5000)
      throw invalid("execution evidence completes before the delivery existed.");
    if (started > Date.now() + 300_000)
      throw invalid("execution evidence starts in the future.");
    if (completed > Date.now() + 300_000)
      throw invalid("execution evidence completes in the future.");
    if (completed - started > 86_400_000 + 300_000)
      throw invalid("execution evidence window exceeds the maximum attempt duration.");
    return evidence;
  }
  throw invalid("task evidence cannot ACK a mention/reply delivery.");
}

/**
 * Outbox rows for resolved mentions of the message identified by
 * `nonce`. Runs inside the sendMessage batch; the author is never
 * notified about their own mention. Ambiguous or unresolved targets
 * never reach this statement (see resolveMentions).
 */
export function enqueueMentionStatement(
  env: Env,
  nonce: string,
  recipientIds: string[],
): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT OR IGNORE INTO delivery_outbox
       (event_type, room_id, source_message_id, recipient_participant_id, idempotency_key)
     SELECT 'mention', msg.room_id, msg.id, j.value,
            'mention:' || msg.id || ':' || j.value
       FROM messages msg, json_each(?) j
      WHERE msg.write_nonce = ? AND j.value <> msg.author_id`,
  ).bind(JSON.stringify(recipientIds), nonce);
}

/** Outbox row for the author of the message being replied to. */
export function enqueueReplyStatement(env: Env, nonce: string): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT OR IGNORE INTO delivery_outbox
       (event_type, room_id, source_message_id, recipient_participant_id, idempotency_key)
     SELECT 'reply', msg.room_id, msg.id, target.author_id,
            'reply:' || msg.id || ':' || target.author_id
       FROM messages msg JOIN messages target ON target.id = msg.reply_to
      WHERE msg.write_nonce = ? AND target.author_id <> msg.author_id`,
  ).bind(nonce);
}

const TASK_AUTHORIZED = `EXISTS (SELECT 1 FROM tasks
  WHERE tasks.task_id = delivery_outbox.task_id
    AND tasks.task_revision = delivery_outbox.task_revision
    AND EXISTS (SELECT 1 ${BOUND}) AND ${currentAuthorization()})`;

const ACK_DEADLINE = "COALESCE(ack_deadline_at, lease_expires_at)";
const DELIVERED_BACKOFF = `CASE attempts
  WHEN 1 THEN 5 WHEN 2 THEN 10 WHEN 3 THEN 20 WHEN 4 THEN 40
  WHEN 5 THEN 80 WHEN 6 THEN 160 WHEN 7 THEN 320 WHEN 8 THEN 640
  ELSE 1280 END`;

function placeholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ");
}

/**
 * One durable alert per dead-letter transition. The unique
 * (delivery_id, recovery_generation) key makes repeated reclaim
 * passes and duplicate executions converge on the same record;
 * a reviewed requeue starts a new generation, so a later
 * dead-letter alerts again. Historical backlog rows are terminal
 * history, not new operational dead-letters, and never alert.
 * Alert rows carry only the delivery id, reason code and counts.
 * The reason code is whitelist-mapped from `terminal_reason`:
 * free-text `last_error` (runner-supplied) is never copied into
 * an alert, so it cannot reach the operator view or Telegram.
 */
function deadLetterAlertStatement(env: Env, ids?: number[]): D1PreparedStatement {
  const filter = ids?.length ? `AND id IN (${placeholders(ids.length)})` : "";
  return env.DB.prepare(
    `INSERT OR IGNORE INTO delivery_alerts
       (delivery_id, recovery_generation, reason_code, attempts)
     SELECT id, recovery_generation,
            CASE WHEN terminal_reason IN
                   ('authorization_lost', 'attempts_exhausted',
                    'delivered_unconfirmed_attempts_exhausted')
                 THEN terminal_reason ELSE 'dead_letter' END, attempts
       FROM delivery_outbox
      WHERE status = 'dead' AND replay_eligible = 1
        AND COALESCE(terminal_reason, '') <> 'historical_backlog_not_replayed'
        ${filter}`,
  ).bind(...(ids ?? []));
}

export async function recordDeadLetterAlerts(env: Env, ids?: number[]): Promise<number> {
  const result = await deadLetterAlertStatement(env, ids).run();
  return result.meta.changes;
}

/**
 * Give every expired attempt an explicit outcome. Task deliveries
 * whose authorization no longer holds dead-letter instead of
 * reviving, so work stopped by an emergency stop or a revoked
 * mapping can never come back through reclaim. A delivered row
 * whose ACK deadline passes unconfirmed returns to `pending` with
 * backoff and a rotated fence on the next claim (or dead-letters
 * at the attempt cap with a recorded reason); it never stalls in
 * `delivered` and is never silently dropped. Requeue happens only
 * while the dispatcher gates hold.
 */
export async function reclaimExpiredDeliveries(
  env: Env,
): Promise<{ reclaimed: number; deadLettered: number; recoveredDelivered: number }> {
  // Candidate ids are selected first so each dead-letter update and
  // its alert record commit in one D1 batch. The UPDATE predicates
  // are repeated in full, so a row that changed after selection is
  // never terminalized or alerted by a stale candidate list.
  const unauthorizedIds = (await env.DB.prepare(
    `SELECT id FROM delivery_outbox
      WHERE status IN ('leased', 'delivered') AND ${ACK_DEADLINE} <= ${NOW}
        AND event_type = 'task_assigned' AND NOT ${TASK_AUTHORIZED}`,
  ).all<{ id: number }>()).results.map(r => r.id);
  let unauthorizedChanges = 0;
  if (unauthorizedIds.length) {
    const [updated] = await env.DB.batch([
      env.DB.prepare(
        `UPDATE delivery_outbox
            SET status = 'dead', lease_owner = NULL, lease_expires_at = NULL,
                attempt_fence = NULL, ack_deadline_at = NULL,
                terminal_reason = 'authorization_lost',
                last_error = 'authorization_lost', updated_at = ${NOW}
          WHERE id IN (${placeholders(unauthorizedIds.length)})
            AND status IN ('leased', 'delivered') AND ${ACK_DEADLINE} <= ${NOW}
            AND event_type = 'task_assigned' AND NOT ${TASK_AUTHORIZED}`,
      ).bind(...unauthorizedIds),
      deadLetterAlertStatement(env, unauthorizedIds),
    ]);
    unauthorizedChanges = updated.meta.changes;
  }
  const exhaustedIds = (await env.DB.prepare(
    `SELECT id FROM delivery_outbox
      WHERE status IN ('leased', 'delivered') AND ${ACK_DEADLINE} <= ${NOW}
        AND attempts >= ?`,
  ).bind(MAX_DELIVERY_ATTEMPTS).all<{ id: number }>()).results.map(r => r.id);
  let exhaustedChanges = 0;
  if (exhaustedIds.length) {
    const [updated] = await env.DB.batch([
      env.DB.prepare(
        `UPDATE delivery_outbox
            SET status = 'dead', lease_owner = NULL, lease_expires_at = NULL,
                attempt_fence = NULL, ack_deadline_at = NULL,
                execution_unknown = CASE WHEN status = 'delivered'
                  OR lease_owner = recipient_participant_id THEN 1
                  ELSE execution_unknown END,
                terminal_reason = CASE WHEN status = 'delivered'
                  THEN 'delivered_unconfirmed_attempts_exhausted' ELSE 'attempts_exhausted' END,
                last_error = CASE WHEN status = 'delivered'
                  THEN 'delivered_unconfirmed' ELSE 'attempts_exhausted' END,
                updated_at = ${NOW}
          WHERE id IN (${placeholders(exhaustedIds.length)})
            AND status IN ('leased', 'delivered') AND ${ACK_DEADLINE} <= ${NOW}
            AND attempts >= ?`,
      ).bind(...exhaustedIds, MAX_DELIVERY_ATTEMPTS),
      deadLetterAlertStatement(env, exhaustedIds),
    ]);
    exhaustedChanges = updated.meta.changes;
  }
  const recovered = await env.DB.prepare(
    `UPDATE delivery_outbox
        SET status = 'pending', lease_owner = NULL, lease_expires_at = NULL,
            attempt_fence = NULL, attempt_started_at = NULL, ack_deadline_at = NULL,
            delivered_at = NULL, last_error = 'delivered_unconfirmed',
            execution_unknown = 1,
            next_attempt_at = strftime('%Y-%m-%dT%H:%M:%fZ','now',
              '+' || (${DELIVERED_BACKOFF}) || ' seconds'),
            updated_at = ${NOW}
      WHERE status = 'delivered' AND ${ACK_DEADLINE} <= ${NOW}
        AND attempts < ? AND replay_eligible = 1
        AND ${enabled("dispatcher_enabled")}
        AND (event_type <> 'task_assigned' OR ${TASK_AUTHORIZED})`,
  ).bind(MAX_DELIVERY_ATTEMPTS).run();
  const back = await env.DB.prepare(
    `UPDATE delivery_outbox
        SET status = 'pending', lease_owner = NULL, lease_expires_at = NULL,
            attempt_fence = NULL, attempt_started_at = NULL, ack_deadline_at = NULL,
            execution_unknown = CASE WHEN lease_owner = recipient_participant_id
              THEN 1 ELSE execution_unknown END,
            next_attempt_at = ${NOW}, updated_at = ${NOW}
      WHERE status = 'leased' AND ${ACK_DEADLINE} <= ${NOW}
        AND attempts < ? AND replay_eligible = 1
        AND ${enabled("dispatcher_enabled")}
        AND (event_type <> 'task_assigned' OR ${TASK_AUTHORIZED})`,
  ).bind(MAX_DELIVERY_ATTEMPTS).run();
  // Idempotent sweep: any dead row whose transition predates this
  // pass (or raced it) still gets exactly one alert record.
  await recordDeadLetterAlerts(env);
  return {
    reclaimed: back.meta.changes + recovered.meta.changes,
    deadLettered: unauthorizedChanges + exhaustedChanges,
    recoveredDelivered: recovered.meta.changes,
  };
}

interface ClaimOptions {
  /** Restrict to one recipient (runner claim). Omit for dispatcher claim. */
  recipientId?: string;
  owner: string;
  limit?: unknown;
  leaseSeconds?: unknown;
}

/**
 * Claim pending deliveries under a lease. The flag predicates live
 * inside the UPDATE, so a stop racing the claim still wins. Agent
 * recipients additionally require agent writes to be enabled.
 */
export async function claimDeliveries(env: Env, options: ClaimOptions): Promise<Delivery[]> {
  await reclaimExpiredDeliveries(env);
  const limit = claimLimit(options.limit);
  const lease = leaseSeconds(options.leaseSeconds);
  const recipient = options.recipientId ? "AND d.recipient_participant_id = ?" : "";
  const { results } = await env.DB.prepare(
    `UPDATE delivery_outbox
        SET status = 'leased', lease_owner = ?,
            lease_expires_at = strftime('%Y-%m-%dT%H:%M:%fZ','now','+' || ? || ' seconds'),
            ack_deadline_at = strftime('%Y-%m-%dT%H:%M:%fZ','now','+' || ? || ' seconds'),
            attempt_fence = lower(hex(randomblob(16))),
            attempt_started_at = ${NOW}, terminal_reason = NULL,
            execution_evidence = NULL, acked_attempt_fence = NULL,
            attempts = attempts + 1, updated_at = ${NOW}
      WHERE id IN (
        SELECT d.id FROM delivery_outbox d
          JOIN participants p ON p.id = d.recipient_participant_id
         WHERE d.status = 'pending' AND d.next_attempt_at <= ${NOW}
           AND d.replay_eligible = 1 AND d.attempts < ?
           AND p.deleted_at IS NULL
           AND ${enabled("dispatcher_enabled")}
           AND (p.kind = 'human' OR ${enabled("agent_writes_enabled")})
           ${recipient}
         ORDER BY d.next_attempt_at, d.id LIMIT ?)
     RETURNING *`,
  )
    .bind(options.owner, lease, lease, MAX_DELIVERY_ATTEMPTS,
      ...(options.recipientId ? [options.recipientId] : []), limit)
    .all<OutboxRow>();
  return results.map(r => deliveryView(r, true));
}

async function transition(
  statement: D1PreparedStatement,
): Promise<Delivery> {
  const row = await statement.first<OutboxRow>();
  if (!row) throw new RoomError("Delivery not found, not leased to you, or no longer valid.", 409);
  return deliveryView(row);
}

/** Mark a leased delivery as handed to the transport. */
export async function markDelivered(
  env: Env, id: number, owner: string, fence: string,
): Promise<Delivery> {
  return transition(env.DB.prepare(
    `UPDATE delivery_outbox
        SET status = 'delivered', delivered_at = ${NOW},
            ack_deadline_at = lease_expires_at, updated_at = ${NOW}
      WHERE id = ? AND status = 'leased' AND lease_owner = ?
        AND attempt_fence = ? AND lease_expires_at > ${NOW}
        AND ${enabled("dispatcher_enabled")}
     RETURNING *`,
  ).bind(id, owner, fence));
}

/**
 * Release a lease without consuming the attempt: the transport had
 * no live socket, so the delivery stays available for polling claim.
 * The fence is cleared, so the released attempt can never ACK later.
 */
export async function releaseDelivery(
  env: Env, id: number, owner: string, fence: string,
): Promise<Delivery> {
  return transition(env.DB.prepare(
    `UPDATE delivery_outbox
        SET status = 'pending', lease_owner = NULL, lease_expires_at = NULL,
            attempt_fence = NULL, attempt_started_at = NULL, ack_deadline_at = NULL,
            attempts = MAX(attempts - 1, 0), next_attempt_at = ${NOW}, updated_at = ${NOW}
      WHERE id = ? AND status = 'leased' AND lease_owner = ? AND attempt_fence = ?
     RETURNING *`,
  ).bind(id, owner, fence));
}

/** Record a failed attempt: back off, or dead-letter at the cap. */
export async function failDelivery(
  env: Env,
  id: number,
  owner: string,
  error: string,
  fence: string,
): Promise<Delivery> {
  const row = await env.DB.prepare(
    `SELECT attempts FROM delivery_outbox
      WHERE id = ? AND status = 'leased' AND lease_owner = ? AND attempt_fence = ?
        AND lease_expires_at > ${NOW}`,
  ).bind(id, owner, fence).first<{ attempts: number }>();
  if (!row)
    throw new RoomError(
      "Delivery not found, not leased to you, or the attempt fence is stale.", 409,
      "attempt_fence_mismatch");
  const dead = row.attempts >= MAX_DELIVERY_ATTEMPTS;
  const next = new Date(Date.now() + backoffSeconds(row.attempts) * 1000).toISOString();
  const update = env.DB.prepare(
    `UPDATE delivery_outbox
        SET status = ?, lease_owner = NULL, lease_expires_at = NULL,
            attempt_fence = NULL, attempt_started_at = NULL, ack_deadline_at = NULL,
            delivered_at = NULL,
            execution_unknown = CASE WHEN ? = 1 THEN 1 ELSE execution_unknown END,
            terminal_reason = ?, next_attempt_at = ?, last_error = ?, updated_at = ${NOW}
      WHERE id = ? AND status = 'leased' AND lease_owner = ? AND attempt_fence = ?
     RETURNING *`,
  ).bind(dead ? "dead" : "pending", error.startsWith("execution_unknown") ? 1 : 0,
    dead ? "attempts_exhausted" : null, next, error.slice(0, 500), id, owner, fence);
  if (!dead) return transition(update);
  // The dead-letter transition and its single alert record commit
  // together; the alert insert re-checks the row is actually dead.
  const [updated] = await env.DB.batch<OutboxRow>([
    update,
    deadLetterAlertStatement(env, [id]),
  ]);
  const deadRow = updated.results[0];
  if (!deadRow)
    throw new RoomError(
      "Delivery not found, not leased to you, or the attempt fence is stale.", 409,
      "attempt_fence_mismatch");
  return deliveryView(deadRow);
}

/**
 * Runner acknowledgement. Fail closed (#26): the ACK must name the
 * current attempt fence before its deadline and carry execution
 * evidence. Expired or superseded attempts, log-only evidence and
 * transport handoffs are rejected; the row then recovers through
 * reclaim instead of being marked done.
 */
export async function ackDelivery(
  env: Env,
  participant: Participant,
  id: number,
  payload: Record<string, unknown> = {},
): Promise<Delivery> {
  const fence = attemptFence(payload);
  const evidence = executionEvidence(payload);
  const row = await env.DB.prepare(
    `SELECT * FROM delivery_outbox WHERE id = ? AND recipient_participant_id = ?`,
  ).bind(id, participant.id).first<OutboxRow>();
  if (!row)
    throw new RoomError("Delivery not found for this recipient.", 409, "delivery_not_found");
  if (row.status !== "leased" && row.status !== "delivered")
    throw new RoomError(
      "Delivery is " + row.status + " and cannot be ACKed.", 409, "delivery_not_ackable");
  if (row.attempt_fence !== fence)
    throw new RoomError(
      "attempt_fence does not match the current delivery attempt; this ACK is stale or superseded.",
      409, "attempt_fence_mismatch");
  const deadline = row.ack_deadline_at ?? row.lease_expires_at;
  if (!deadline || Date.parse(deadline) <= Date.now())
    throw new RoomError(
      "The delivery attempt expired before its ACK; it will recover with a rotated fence.",
      409, "attempt_expired");
  if (row.status === "leased" && row.lease_owner !== participant.id)
    throw new RoomError(
      "This attempt is leased to the dispatcher and has not been delivered yet.",
      409, "attempt_not_owned");
  const verified = await verifyExecutionEvidence(env, participant, row, evidence);
  const agentGate = participant.kind === "human"
    ? "1 = 1" : enabled("agent_writes_enabled");
  return transition(env.DB.prepare(
    `UPDATE delivery_outbox
        SET status = 'acked', acked_at = ${NOW}, lease_owner = NULL,
            lease_expires_at = NULL, ack_deadline_at = NULL,
            execution_unknown = 0,
            execution_evidence = ?, acked_attempt_fence = attempt_fence,
            attempt_fence = NULL, updated_at = ${NOW}
      WHERE id = ? AND recipient_participant_id = ? AND attempt_fence = ?
        AND status IN ('leased', 'delivered') AND ${ACK_DEADLINE} > ${NOW}
        AND (status = 'delivered' OR lease_owner = ?)
        AND ${enabled("dispatcher_enabled")} AND ${agentGate}
        AND (event_type <> 'task_assigned' OR ${TASK_AUTHORIZED})
     RETURNING *`,
  ).bind(JSON.stringify(verified), id, participant.id, fence, participant.id));
}

/** Extend the caller's current attempt on one of their deliveries. */
export async function heartbeatDelivery(
  env: Env,
  participant: Participant,
  id: number,
  payload: Record<string, unknown>,
): Promise<Delivery> {
  const fence = attemptFence(payload);
  return transition(env.DB.prepare(
    `UPDATE delivery_outbox
        SET lease_expires_at = strftime('%Y-%m-%dT%H:%M:%fZ','now','+' || ? || ' seconds'),
            ack_deadline_at = strftime('%Y-%m-%dT%H:%M:%fZ','now','+' || ? || ' seconds'),
            updated_at = ${NOW}
      WHERE id = ? AND recipient_participant_id = ? AND attempt_fence = ?
        AND status IN ('leased', 'delivered') AND ${ACK_DEADLINE} > ${NOW}
        AND (status = 'delivered' OR lease_owner = ?)
     RETURNING *`,
  ).bind(leaseSeconds(payload.lease_seconds), leaseSeconds(payload.lease_seconds),
    id, participant.id, fence, participant.id));
}

/** Runner-reported failure for one of their leased deliveries. */
export async function reportDeliveryFailure(
  env: Env,
  participant: Participant,
  id: number,
  payload: Record<string, unknown>,
): Promise<Delivery> {
  const error = typeof payload.error === "string" && payload.error ? payload.error : "runner_error";
  return failDelivery(env, id, participant.id, error, attemptFence(payload));
}

function requireOperator(participant: Participant): void {
  if (participant.kind !== "human" || !participant.isAdmin)
    throw new RoomError(
      "Dead-letter recovery is limited to the human operator.", 403, "operator_required");
}

function recoveryRequestId(payload: Record<string, unknown>): string {
  const value = payload.recovery_request_id ?? payload.recoveryRequestId;
  if (typeof value !== "string" || value !== value.trim() ||
      value.length < 8 || value.length > 128 || /[\x00-\x1f\x7f]/.test(value))
    throw new RoomError(
      "recovery_request_id is required so a repeated recovery request converges instead of requeueing twice.",
      400, "recovery_request_id_required");
  return value;
}

function requeueReason(payload: Record<string, unknown>): string {
  const value = payload.reason;
  if (typeof value !== "string" || value.trim().length < 3 || value.length > 500 ||
      /[\x00-\x1f\x7f]/.test(value))
    throw new RoomError(
      "A recorded review reason is required to requeue a dead-lettered delivery.",
      400, "review_reason_required");
  return value.trim();
}

interface RecoveryAuditRow {
  delivery_id: number;
  recovery_request_id: string;
  actor_participant_id: string;
  reason: string;
  recovery_generation: number;
}

/**
 * Reviewed recovery from `dead` (#30). Only the human operator may
 * requeue, only with an explicit review marker, a recorded reason
 * and a recovery_request_id. The request id makes the action
 * idempotent: replaying the same reviewed request returns the
 * already-requeued delivery instead of starting another generation,
 * so parallel executions converge. Requeue clears the old fence
 * (the next claim mints a fresh one), resets the attempt budget,
 * increments the recovery generation and writes an audit entry in
 * the same batch. It never clears `execution_unknown`: a requeued
 * unknown delivery is claimed with that flag set and the runner
 * must reconcile, re-executing only under the idempotency-guarantee
 * path. Historical backlog rows and task deliveries whose
 * authorization is still lost cannot be requeued.
 */
export async function requeueDelivery(
  env: Env,
  participant: Participant,
  id: number,
  payload: Record<string, unknown> = {},
): Promise<Delivery> {
  requireOperator(participant);
  if (payload.reviewed !== true)
    throw new RoomError(
      "Dead-letter requeue requires an explicit reviewed action.", 400, "review_required");
  const requestId = recoveryRequestId(payload);
  const reason = requeueReason(payload);
  // A recovery_request_id is a global idempotency key: replaying
  // it against a different delivery, actor or reason conflicts
  // instead of silently starting a second recovery.
  const existing = await env.DB.prepare(
    `SELECT delivery_id, recovery_request_id, actor_participant_id, reason, recovery_generation
       FROM delivery_recovery_audit
      WHERE recovery_request_id = ?`,
  ).bind(requestId).first<RecoveryAuditRow>();
  if (existing) {
    if (existing.delivery_id !== id ||
        existing.actor_participant_id !== participant.id || existing.reason !== reason)
      throw new RoomError(
        "recovery_request_id was already used with a different delivery, actor or reason.",
        409, "recovery_request_conflict");
    const current = await env.DB.prepare(
      `SELECT * FROM delivery_outbox WHERE id = ?`,
    ).bind(id).first<OutboxRow>();
    if (!current) throw new RoomError("Delivery not found.", 404, "delivery_not_found");
    return deliveryView(current);
  }
  const row = await env.DB.prepare(
    `SELECT *, (${TASK_AUTHORIZED}) AS task_authorized
       FROM delivery_outbox WHERE id = ?`,
  ).bind(id).first<OutboxRow & { task_authorized: number }>();
  if (!row) throw new RoomError("Delivery not found.", 404, "delivery_not_found");
  if (row.status !== "dead")
    throw new RoomError(
      "Only a dead-lettered delivery can be requeued; this delivery is " + row.status + ".",
      409, "delivery_not_dead");
  if (row.replay_eligible !== 1 || row.terminal_reason === "historical_backlog_not_replayed")
    throw new RoomError(
      "Historical backlog deliveries are terminal history and cannot be requeued.",
      409, "delivery_not_requeueable");
  if (row.event_type === "task_assigned" && row.task_authorized !== 1)
    throw new RoomError(
      "Task authorization no longer holds; fix the authorization before requeueing.",
      409, "authorization_lost");
  const generation = row.recovery_generation + 1;
  const [updated] = await env.DB.batch<OutboxRow>([
    env.DB.prepare(
      `UPDATE delivery_outbox
          SET status = 'pending', lease_owner = NULL, lease_expires_at = NULL,
              attempt_fence = NULL, attempt_started_at = NULL, ack_deadline_at = NULL,
              delivered_at = NULL, acked_at = NULL, execution_evidence = NULL,
              acked_attempt_fence = NULL, terminal_reason = NULL, last_error = NULL,
              attempts = 0, recovery_generation = recovery_generation + 1,
              requeue_count = requeue_count + 1,
              last_requeued_at = ${NOW}, last_requeued_by = ?,
              last_requeue_reason = ?, last_recovery_request_id = ?,
              next_attempt_at = ${NOW}, updated_at = ${NOW}
        WHERE id = ? AND status = 'dead' AND recovery_generation = ?
          AND replay_eligible = 1
          AND COALESCE(terminal_reason, '') <> 'historical_backlog_not_replayed'
          AND (event_type <> 'task_assigned' OR ${TASK_AUTHORIZED})
       RETURNING *`,
    ).bind(participant.id, reason, requestId, id, row.recovery_generation),
    env.DB.prepare(
      `INSERT OR IGNORE INTO delivery_recovery_audit
         (delivery_id, recovery_request_id, action, actor_participant_id, reason,
          previous_status, previous_terminal_reason, previous_attempts, recovery_generation)
       SELECT id, ?, 'requeue', ?, ?, 'dead', ?, ?, recovery_generation
         FROM delivery_outbox
        WHERE id = ? AND status = 'pending' AND recovery_generation = ?
          AND last_recovery_request_id = ?`,
    ).bind(requestId, participant.id, reason, row.terminal_reason, row.attempts,
      id, generation, requestId),
  ]);
  const requeued = updated.results[0];
  if (!requeued) {
    // A parallel execution may have applied the same reviewed
    // request first; converge on its result instead of failing.
    const raced = await env.DB.prepare(
      `SELECT delivery_id, recovery_request_id, actor_participant_id, reason, recovery_generation
         FROM delivery_recovery_audit
        WHERE recovery_request_id = ?`,
    ).bind(requestId).first<RecoveryAuditRow>();
    if (raced && raced.delivery_id === id &&
        raced.actor_participant_id === participant.id && raced.reason === reason) {
      const current = await env.DB.prepare(
        `SELECT * FROM delivery_outbox WHERE id = ?`,
      ).bind(id).first<OutboxRow>();
      if (current) return deliveryView(current);
    }
    throw new RoomError(
      "Delivery state changed before the requeue could be applied.", 409,
      "delivery_state_changed");
  }
  return deliveryView(requeued);
}

export interface DeliveryAlert {
  id: number;
  deliveryId: number;
  recoveryGeneration: number;
  reasonCode: string;
  attempts: number;
  notificationStatus: string;
  notificationAttempts: number;
  /** True when definite failures hit the cap: no further sends. */
  notificationExhausted: boolean;
  /** True when the accumulated-send policy expired the alert unsent. */
  notificationExpired: boolean;
  /** Operator resolution of an unknown alert, when recorded. */
  resolution: "confirmed_sent" | "approved_resend" | null;
  lastNotificationError: string | null;
  nextNotificationAt: string | null;
  notifiedAt: string | null;
  deliveryStatus: string;
  createdAt: string;
  updatedAt: string;
}

interface DeliveryAlertRow {
  id: number; delivery_id: number; recovery_generation: number;
  reason_code: string; attempts: number; notification_status: string;
  notification_attempts: number; notified_at: string | null;
  last_notification_error: string | null;
  next_notification_at: string | null;
  delivery_status: string; created_at: string; updated_at: string;
}

function deliveryAlertView(r: DeliveryAlertRow): DeliveryAlert {
  return {
    id: r.id,
    deliveryId: r.delivery_id,
    recoveryGeneration: r.recovery_generation,
    reasonCode: r.reason_code,
    attempts: r.attempts,
    notificationStatus: r.notification_status,
    notificationAttempts: r.notification_attempts,
    notificationExhausted:
      r.notification_status === "failed" && r.notification_attempts >= 3,
    notificationExpired:
      r.last_notification_error === "expired_stale_accumulated",
    // Resolution markers carry the recovery_request_id suffix
    // (`<marker>:<request id>`) so the audit insert can bind to
    // the exact transition; prefix matching also reads the
    // pre-suffix markers written before that binding existed.
    resolution:
      r.last_notification_error?.startsWith("operator_confirmed_sent")
        ? "confirmed_sent"
        : r.last_notification_error?.startsWith(
            "operator_approved_resend_duplicate_possible")
          ? "approved_resend"
          : null,
    lastNotificationError: r.last_notification_error,
    nextNotificationAt: r.next_notification_at,
    notifiedAt: r.notified_at,
    deliveryStatus: r.delivery_status,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

/** Operator-visible dead-letter alerts: ids, reason codes and counts only. */
export async function listDeliveryAlerts(
  env: Env,
  participant: Participant,
): Promise<DeliveryAlert[]> {
  requireOperator(participant);
  const { results } = await env.DB.prepare(
    `SELECT a.*, d.status AS delivery_status
       FROM delivery_alerts a
       JOIN delivery_outbox d ON d.id = a.delivery_id
      ORDER BY a.id DESC LIMIT 200`,
  ).all<DeliveryAlertRow>();
  return results.map(deliveryAlertView);
}

/**
 * One alert by id, queried directly. Resolution responses must
 * not depend on the bounded operator list above: an alert older
 * than the newest 200 rows is still resolvable and viewable.
 */
async function getDeliveryAlert(
  env: Env,
  alertId: number,
): Promise<DeliveryAlert | null> {
  const row = await env.DB.prepare(
    `SELECT a.*, d.status AS delivery_status
       FROM delivery_alerts a
       JOIN delivery_outbox d ON d.id = a.delivery_id
      WHERE a.id = ?`,
  ).bind(alertId).first<DeliveryAlertRow>();
  return row ? deliveryAlertView(row) : null;
}

export interface UnknownAlertResolution {
  alert: DeliveryAlert;
  resolution: "confirmed_sent" | "approved_resend";
  /** True for approved_resend: the original send may have landed. */
  duplicatePossibility: boolean;
}

/**
 * Operator confirmation of an unknown dead-letter alert (#33).
 * An unknown row never leaves `unknown` on its own: no send pass,
 * reclaim or timeout transitions it. Only the human operator may
 * resolve it, only with an explicit review marker, a recorded
 * reason and a recovery_request_id, choosing exactly one of:
 * - `confirmed_sent`: the operator verified out of band that the
 *   alert arrived; the row becomes `sent` and is never resent.
 * - `approved_resend`: the operator accepts that the original
 *   send may already have landed, so a resend can duplicate the
 *   alert. That duplicate possibility is recorded on the row
 *   (`operator_approved_resend_duplicate_possible:<request id>`)
 *   and returned in the response; the row returns to `pending`
 *   with an explicit one-send budget (below). There is no
 *   automatic resend path.
 *
 * Resend budget policy: each operator approval grants exactly
 * ONE send attempt, persisted before any claim by pinning
 * `notification_attempts` to cap-1 (2 of 3), so the next claim
 * consumes the budget by reaching the cap whatever the outcome
 * — sent, definite failure, or unknown. A definite failure or
 * timeout therefore never restores the budget and never
 * auto-retries: the row ends exhausted (`failed` at the cap)
 * or `unknown`. Over an alert's lifetime, automatic sends stop
 * at the attempt cap and at the first unknown; every further
 * send needs a fresh unknown state plus a fresh operator
 * approval, and each such approval again grants exactly one
 * attempt. (The audit entry preserves the pre-resolution
 * attempt count, since pinning overwrites the counter.)
 * An approved resend is fresh operator intent, so the 7-day
 * accumulated-send sweep never expires it by alert age; it
 * sends on the first activated pass, still under the per-run
 * cap (see src/notify.ts).
 *
 * Audit atomicity: the transition and its audit entry bind to
 * each other in one batch. The UPDATE refuses to run when an
 * audit row already owns the recovery_request_id, and the
 * audit INSERT only fires for the exact marker (including the
 * request id) that this transition wrote. So the audit row
 * exists if and only if this transition happened: a global-key
 * conflict cannot leave a transition without audit, and a
 * racing operator cannot leave an audit row without the
 * transition. A concurrent replay of the same request then
 * converges on the recorded resolution instead of failing.
 * Replay identity is exact: delivery, recovery generation
 * (delivery + generation uniquely identifies the alert), actor,
 * reason and resolution must all match, or the reuse is a 409.
 *
 * Audit action enum workaround: the audit table's action enum
 * still only admits 'requeue' (0029), so alert resolutions
 * record action='requeue' with previous_status='alert_unknown'
 * and the resolution kind in previous_terminal_reason. Readers
 * must key on previous_status, not action, to tell alert
 * resolutions from delivery requeues. Widening the enum needs
 * a migration slot after the PR #22 numbering (0030-0033
 * reserved); that normalization is tracked as an activation
 * checklist follow-up under issue #33 (docs/PREDEPLOY-PR17.md).
 */
export async function resolveUnknownAlert(
  env: Env,
  participant: Participant,
  alertId: number,
  payload: Record<string, unknown> = {},
): Promise<UnknownAlertResolution> {
  requireOperator(participant);
  if (payload.reviewed !== true)
    throw new RoomError(
      "Unknown-alert resolution requires an explicit reviewed action.",
      400, "review_required");
  const resolution = payload.resolution;
  if (resolution !== "confirmed_sent" && resolution !== "approved_resend")
    throw new RoomError(
      "resolution must be confirmed_sent or approved_resend.",
      400, "resolution_required");
  const requestId = recoveryRequestId(payload);
  const reason = requeueReason(payload);
  // The marker embeds the request id so the audit insert can
  // bind to exactly this transition (see the doc comment).
  const marker = (resolution === "confirmed_sent"
    ? "operator_confirmed_sent"
    : "operator_approved_resend_duplicate_possible") + ":" + requestId;
  const alertView = async (): Promise<DeliveryAlert> => {
    const found = await getDeliveryAlert(env, alertId);
    if (!found) throw new RoomError("Alert not found.", 404, "alert_not_found");
    return found;
  };
  const existing = await env.DB.prepare(
    `SELECT delivery_id, recovery_request_id, actor_participant_id, reason,
            recovery_generation, previous_status, previous_terminal_reason
       FROM delivery_recovery_audit
      WHERE recovery_request_id = ?`,
  ).bind(requestId).first<RecoveryAuditRow & {
    previous_status: string; previous_terminal_reason: string | null;
  }>();
  const alert = await env.DB.prepare(
    `SELECT * FROM delivery_alerts WHERE id = ?`,
  ).bind(alertId).first<{
    id: number; delivery_id: number; recovery_generation: number;
    notification_status: string; notification_attempts: number;
  }>();
  if (!alert) throw new RoomError("Alert not found.", 404, "alert_not_found");
  if (existing) {
    // Exact replay identity: delivery + recovery generation
    // uniquely identifies the alert, so a request id recorded
    // against another generation of the same delivery is a
    // conflict, not a replay of this alert's resolution.
    if (existing.delivery_id !== alert.delivery_id ||
        existing.recovery_generation !== alert.recovery_generation ||
        existing.actor_participant_id !== participant.id ||
        existing.reason !== reason ||
        existing.previous_status !== "alert_unknown" ||
        existing.previous_terminal_reason !== resolution)
      throw new RoomError(
        "recovery_request_id was already used with a different alert, actor, reason or resolution.",
        409, "recovery_request_conflict");
    return {
      alert: await alertView(),
      resolution,
      duplicatePossibility: resolution === "approved_resend",
    };
  }
  if (alert.notification_status !== "unknown")
    throw new RoomError(
      "Only an unknown alert can be resolved; this alert is " +
        alert.notification_status + ".",
      409, "alert_not_unknown");
  const [updated] = await env.DB.batch([
    env.DB.prepare(
      resolution === "confirmed_sent"
        ? `UPDATE delivery_alerts
              SET notification_status = 'sent',
                  last_notification_error = ?,
                  claim_fence = NULL, next_notification_at = NULL,
                  notified_at = ${NOW}, updated_at = ${NOW}
            WHERE id = ? AND notification_status = 'unknown'
              AND NOT EXISTS (SELECT 1 FROM delivery_recovery_audit
                               WHERE recovery_request_id = ?)
           RETURNING id`
        : `UPDATE delivery_alerts
              SET notification_status = 'pending',
                  last_notification_error = ?,
                  -- One-send budget, persisted before any claim:
                  -- pinning attempts to cap-1 (2 of 3) means the
                  -- next claim reaches the cap and consumes the
                  -- budget whatever the outcome. No outcome
                  -- restores it; see the policy in the doc comment.
                  notification_attempts = 2,
                  claim_fence = NULL, next_notification_at = ${NOW},
                  updated_at = ${NOW}
            WHERE id = ? AND notification_status = 'unknown'
              AND NOT EXISTS (SELECT 1 FROM delivery_recovery_audit
                               WHERE recovery_request_id = ?)
           RETURNING id`,
    ).bind(marker, alertId, requestId),
    env.DB.prepare(
      `INSERT OR IGNORE INTO delivery_recovery_audit
         (delivery_id, recovery_request_id, action, actor_participant_id, reason,
          previous_status, previous_terminal_reason, previous_attempts,
          recovery_generation)
       SELECT delivery_id, ?, 'requeue', ?, ?, 'alert_unknown', ?,
              ?, recovery_generation
         FROM delivery_alerts
        WHERE id = ? AND last_notification_error = ?`,
    ).bind(requestId, participant.id, reason, resolution,
      alert.notification_attempts, alertId, marker),
  ]);
  if (!updated.results[0]) {
    // Lost a race. If the winner was this exact request (same
    // alert identity, actor, reason, resolution), converge on
    // its recorded resolution; anything else is a conflict and
    // neither the transition nor an audit row was written here.
    const raced = await env.DB.prepare(
      `SELECT delivery_id, recovery_request_id, actor_participant_id, reason,
              recovery_generation, previous_status, previous_terminal_reason
         FROM delivery_recovery_audit
        WHERE recovery_request_id = ?`,
    ).bind(requestId).first<RecoveryAuditRow & {
      previous_status: string; previous_terminal_reason: string | null;
    }>();
    if (!raced || raced.delivery_id !== alert.delivery_id ||
        raced.recovery_generation !== alert.recovery_generation ||
        raced.actor_participant_id !== participant.id ||
        raced.reason !== reason ||
        raced.previous_status !== "alert_unknown" ||
        raced.previous_terminal_reason !== resolution)
      throw new RoomError(
        "Alert state changed before the resolution could be applied.", 409,
        "alert_state_changed");
  }
  return {
    alert: await alertView(),
    resolution,
    duplicatePossibility: resolution === "approved_resend",
  };
}

/** The caller's deliveries, or all of them for the human operator. */
export async function listDeliveries(
  env: Env,
  participant: Participant,
  status?: string,
): Promise<Delivery[]> {
  const valid: DeliveryStatus[] = ["pending", "leased", "delivered", "acked", "dead"];
  const filter = valid.includes(status as DeliveryStatus) ? status : null;
  const operator = participant.kind === "human" && participant.isAdmin;
  const { results } = await env.DB.prepare(
    `SELECT * FROM delivery_outbox
      WHERE (? = 1 OR recipient_participant_id = ?)
        AND (? IS NULL OR status = ?)
      ORDER BY id DESC LIMIT 200`,
  ).bind(operator ? 1 : 0, participant.id, filter, filter).all<OutboxRow>();
  return results.map(r => deliveryView(r));
}

/** One candidate for dispatcher-side assignment ranking (issue #16). */
export interface AssigneeCandidate {
  participantId: string;
  /**
   * Permission gate, evaluated server-side before ranking: verified
   * independent identity, room membership and a current agent
   * mapping whose BOUND/currentAuthorization predicates hold for
   * the work. A mention or a relayed request never sets this.
   */
  authorized: boolean;
  /** Verified capabilities. Unknown capability is not zero skill; it is unverified, so it cannot pass a required-capability filter. */
  capabilities: string[];
  /** Inside its availability window with a fresh heartbeat. */
  available: boolean;
  /** False when the runner reports no quota headroom. */
  quotaHeadroom?: boolean;
  /** Measured task-class evaluation score; higher is better. */
  evalScore?: number;
  /** Reliability/recency score from prior receipts; higher is better. */
  reliability?: number;
  /** Relative cost rank; lower is cheaper. Unknown cost ranks last. */
  costRank?: number;
  /** Current load; lower is freer. */
  load?: number;
}

export interface AssigneeSelection {
  selected: string | null;
  rejected: Array<{ participantId: string; reason: string }>;
}

/**
 * Assignment criteria as recorded on issue #16: hard filters first
 * (verified independent identity and permission, membership and
 * scope via `authorized`, verified required capabilities,
 * availability window, quota headroom), then ranking by evaluation,
 * reliability, free-tier/cost and load, with participant id as the
 * deterministic tie-break. Ranking never widens permission: a
 * candidate that fails a filter is out no matter how cheap or well
 * scored. Review tasks should additionally prefer a different
 * provider/model than the author, which callers express by
 * filtering the author's provider out of the candidate list. This
 * ranks candidates for an already-authorized assignment; the
 * approved-task flow in tasks.ts remains the only grant of work.
 */
export function selectAssignee(
  candidates: AssigneeCandidate[],
  requiredCapabilities: string[],
): AssigneeSelection {
  const rejected: AssigneeSelection["rejected"] = [];
  const eligible = candidates.filter(c => {
    if (!c.authorized) {
      rejected.push({ participantId: c.participantId, reason: "not_authorized" });
      return false;
    }
    const missing = requiredCapabilities.filter(cap => !c.capabilities.includes(cap));
    if (missing.length) {
      rejected.push({ participantId: c.participantId, reason: "missing_capability:" + missing.join(",") });
      return false;
    }
    if (!c.available) {
      rejected.push({ participantId: c.participantId, reason: "unavailable" });
      return false;
    }
    if (c.quotaHeadroom === false) {
      rejected.push({ participantId: c.participantId, reason: "no_quota_headroom" });
      return false;
    }
    return true;
  });
  eligible.sort((a, b) =>
    (b.evalScore ?? 0) - (a.evalScore ?? 0) ||
    (b.reliability ?? 0) - (a.reliability ?? 0) ||
    (a.costRank ?? Number.POSITIVE_INFINITY) - (b.costRank ?? Number.POSITIVE_INFINITY) ||
    (a.load ?? 0) - (b.load ?? 0) ||
    a.participantId.localeCompare(b.participantId));
  return { selected: eligible[0]?.participantId ?? null, rejected };
}

/**
 * A delivery transport. `delivered` means the recipient's live
 * channel accepted the payload (including the attempt fence the
 * recipient must present with execution evidence to ACK),
 * `no_socket` means nobody is connected right now (leave the row
 * for polling claim), and `failed` consumes an attempt. Transport
 * acceptance alone never ACKs a delivery.
 */
export interface DeliveryTransport {
  send(delivery: Delivery): Promise<"delivered" | "no_socket" | "failed">;
}

/**
 * Default transport while no WebSocket hub is bound: runners claim
 * deliveries by polling, and /sync stays the source of truth. A
 * Durable Objects WebSocket transport can replace this without
 * touching claim, ack or retry semantics.
 */
export const pollTransport: DeliveryTransport = {
  async send() {
    return "no_socket";
  },
};

/** One dispatcher pass: claim a batch and hand each row to the transport. */
export async function dispatchOnce(
  env: Env,
  transport: DeliveryTransport = pollTransport,
  owner = "dispatcher",
): Promise<{ claimed: number; delivered: number; released: number; failed: number }> {
  const claimed = await claimDeliveries(env, { owner, limit: 20 });
  let delivered = 0;
  let released = 0;
  let failed = 0;
  for (const delivery of claimed) {
    try {
      const outcome = await transport.send(delivery);
      if (outcome === "delivered") {
        await markDelivered(env, delivery.id, owner, delivery.attemptFence!);
        delivered++;
      } else if (outcome === "no_socket") {
        await releaseDelivery(env, delivery.id, owner, delivery.attemptFence!);
        released++;
      } else {
        await failDelivery(env, delivery.id, owner, "transport_failed", delivery.attemptFence!);
        failed++;
      }
    } catch {
      await failDelivery(env, delivery.id, owner, "transport_error", delivery.attemptFence!).catch(() => {});
      failed++;
    }
  }
  return { claimed: claimed.length, delivered, released, failed };
}
