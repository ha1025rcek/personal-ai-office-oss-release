#!/usr/bin/env node
/**
 * Provider-independent delivery runner (client side).
 *
 * A runner polls the delivery outbox with its participant token,
 * invokes provider-specific work for each claimed delivery, and ACKs
 * only with execution evidence returned by that work. Delivery is
 * not execution: logging a delivery, receiving it over a transport
 * or writing a local record can never ACK it. For task_assigned
 * deliveries the runner still claims the task through the normal
 * task flow and ACKs with the task claim fence or receipt ref as
 * evidence. Every claim carries an attempt fence; ACK, heartbeat
 * and fail must present the current fence, so expired or superseded
 * attempts cannot close a delivery. The server-side fences stay
 * the authority; the local dedupe store only stops a redelivery
 * after a crash from executing twice on this machine, and it
 * persists the execution evidence so a post-crash replay can ACK
 * the new attempt without re-executing.
 *
 * Usage: import createRunner() and plug in a real provider adapter
 * (CLI, MCP, HTTP) whose invoke() returns execution evidence:
 *   { kind: "model_turn", ref: "<provider run id>" }
 *   { kind: "task_claim", ref: task.claimId }
 *   { kind: "task_receipt", ref: receiptRef }
 *   { kind: "message_posted", ref: "<message id>" }
 * Running this file directly refuses to claim anything: there is
 * no log-only mode.
 */
import { readFileSync, writeFileSync } from "node:fs";

const EVIDENCE_KINDS = new Set(
  ["model_turn", "task_claim", "task_receipt", "message_posted", "tool_result"]);

/**
 * Hard cap on re-executions of an unknown delivery, and only for
 * work with an explicit idempotency guarantee. The budget is
 * persisted in the intent record, so it survives runner restarts.
 */
export const MAX_IDEMPOTENT_REINVOKES = 1;

/**
 * Deterministic work key for one unit of agent work (issue #30
 * duplicate-execution prevention). Parallel executions derive the
 * same key from the same scope and slug, so the first execution's
 * branch/PR/issue claim is discoverable by every later one.
 */
export function workKeyFor(scope, slug) {
  const clean = value => String(value ?? "").toLowerCase().trim()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  const key = "office:" + clean(scope) + ":" + clean(slug);
  if (!clean(scope) || !clean(slug)) throw new Error("work key scope and slug are required");
  return key;
}

/** Deterministic claim branch for a work slug. */
export function workBranchFor(slug, owner = "agent-02") {
  return owner + "/" + String(slug ?? "").toLowerCase().trim()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

/**
 * Find the existing open claim for a work key among GitHub issues
 * and PRs: a title carrying `[work:<key>]`, or a PR whose head is
 * the deterministic claim branch. Closed duplicates never count as
 * the claim when an open canonical item exists; the caller must
 * reuse the returned item (or stand down) instead of creating a
 * second issue, branch or PR for the same work.
 *
 * Atomicity contract: this lookup alone cannot win a race. The
 * claim becomes atomic at branch creation — GitHub creates a ref
 * exactly once, so a parallel execution that loses the create
 * (422 already-exists) must re-run this lookup and reuse the
 * winner's claim instead of pushing its own branch. A stale open
 * claim is reused, not duplicated; takeover happens by closing
 * the stale claim first (a closed item no longer matches, so a
 * reopened issue can be claimed again under the same key).
 */
export function existingWorkClaim(items, key) {
  const marker = "[work:" + key + "]";
  const branch = workBranchFor(key.split(":").at(-1));
  const open = (items ?? []).filter(item => item && item.state === "open");
  return open.find(item =>
    String(item.title ?? "").includes(marker) ||
    item.headRef === branch ||
    item.head?.ref === branch) ?? null;
}

/**
 * Normalize an invoke() result into execution evidence, or return
 * null. A missing result, a bare string, or a log/transport record
 * is not evidence: the delivery must not be ACKed.
 */
export function executionEvidenceFrom(result, window = {}) {
  const raw = result?.executionEvidence ?? result?.execution_evidence ??
    result?.evidence ?? (result?.kind && result?.ref ? result : null);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (!EVIDENCE_KINDS.has(raw.kind)) return null;
  if (typeof raw.ref !== "string" || !raw.ref.trim() || raw.ref.length > 512) return null;
  const startedAt = raw.startedAt ?? raw.started_at ?? window.startedAt;
  const completedAt = raw.completedAt ?? raw.completed_at ?? window.completedAt;
  if ((raw.kind === "model_turn" || raw.kind === "tool_result") && (!startedAt || !completedAt))
    return null;
  return { kind: raw.kind, ref: raw.ref, startedAt, completedAt };
}

/**
 * Idempotency-key dedupe with durable execution intents.
 *
 * Before invoke() runs, the runner persists an intent record for
 * the delivery. After invoke(), the execution evidence is
 * persisted before the ACK. The pair separates three states on
 * redelivery:
 * - evidence present: executed; ACK the new attempt from stored
 *   evidence without re-executing.
 * - intent present, evidence absent: unknown. The previous
 *   execution may or may not have produced side effects, so the
 *   runner reconciles against server state (task receipt, own
 *   reply to the source message) and never re-executes by
 *   default: an unobservable effect is not proof that no
 *   external effect happened. Re-execution is allowed only for
 *   work with an explicit idempotency guarantee (a task the
 *   server marks side-effect-free with retries remaining, or an
 *   adapter-declared idempotent delivery), reusing the same
 *   idempotency key, at most MAX_IDEMPOTENT_REINVOKES times.
 *   Otherwise the attempt is recorded as execution_unknown and
 *   the server backoff/attempt cap dead-letters it for manual
 *   review instead of guessing.
 * - neither: fresh delivery. A legacy key recorded by a
 *   pre-evidence runner is treated exactly like unknown: it
 *   reconciles first and re-executes only under the same
 *   idempotency exception.
 */
export class DedupeStore {
  constructor(path) {
    this.path = path ?? null;
    this.keys = new Set();
    this.evidence = new Map();
    this.intents = new Map();
    this.claims = new Map();
    if (this.path) {
      try {
        const saved = JSON.parse(readFileSync(this.path, "utf8"));
        const keys = Array.isArray(saved) ? saved : saved.keys ?? [];
        for (const key of keys) this.keys.add(key);
        for (const [k, v] of Object.entries(saved.evidence ?? {})) this.evidence.set(k, v);
        for (const [k, v] of Object.entries(saved.intents ?? {})) this.intents.set(k, v);
        for (const [k, v] of Object.entries(saved.claims ?? {})) this.claims.set(k, v);
      } catch {
        /* first run: no store yet */
      }
    }
  }
  persist() {
    if (!this.path) return;
    // Bounded local record; the server fence remains authoritative.
    writeFileSync(this.path, JSON.stringify({
      keys: [...this.keys].slice(-5000),
      evidence: Object.fromEntries([...this.evidence].slice(-5000)),
      intents: Object.fromEntries([...this.intents].slice(-5000)),
      claims: Object.fromEntries([...this.claims].slice(-500)),
    }));
  }
  has(key) {
    return this.keys.has(key);
  }
  evidenceFor(key) {
    return this.evidence.get(key) ?? null;
  }
  add(key, evidence) {
    this.keys.add(key);
    if (evidence) this.evidence.set(key, evidence);
    this.persist();
  }
  intentFor(key) {
    return this.intents.get(key) ?? null;
  }
  /** Persist the pre-execution intent. Throws if it cannot be made durable. */
  recordIntent(key, intent) {
    this.intents.set(key, intent);
    this.persist();
  }
  clearIntent(key) {
    if (this.intents.delete(key)) {
      try { this.persist(); } catch { /* evidence presence still dedupes */ }
    }
  }
  /**
   * Claim request id for one task revision, persisted before the
   * claim call so a lost response replays to the same fence (#18).
   */
  claimRequestId(taskKey) {
    let id = this.claims.get(taskKey);
    if (!id) {
      id = "claim-" + crypto.randomUUID();
      this.claims.set(taskKey, id);
      this.persist();
    }
    return id;
  }
  clearClaim(taskKey) {
    this.claims.delete(taskKey);
    this.persist();
  }
}

export function createRunner({
  baseUrl,
  token,
  invoke,
  dedupe = new DedupeStore(),
  leaseSeconds = 300,
  fetchImpl = fetch,
  // Adapter declaration that re-executing this delivery is safe:
  // the work is idempotent under the delivery idempotency key.
  // Default false: unknown deliveries are never re-executed.
  // Task deliveries additionally require the server-side
  // guarantee (sideEffects false with retries remaining).
  isIdempotent = () => false,
}) {
  if (!baseUrl || !token) throw new Error("baseUrl and token are required");
  if (typeof invoke !== "function") throw new Error("invoke handler is required");
  const base = baseUrl.replace(/\/$/, "");

  async function api(path, body) {
    const res = await fetchImpl(base + path, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        authorization: "Bearer " + token,
        "content-type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(path + " -> " + res.status + " " + (data.error ?? ""));
    return data;
  }

  const currentAttempts = new Map();
  function resolveDelivery(delivery) {
    const found = delivery && typeof delivery === "object"
      ? delivery : currentAttempts.get(delivery);
    if (!found?.attemptFence)
      throw new Error("delivery attempt fence unavailable; claim the delivery before transitioning it");
    return found;
  }

  /** Claim pending deliveries addressed to this participant. */
  async function poll(limit = 20) {
    const { deliveries } = await api("/api/deliveries/claim", {
      limit,
      lease_seconds: leaseSeconds,
    });
    for (const delivery of deliveries) currentAttempts.set(delivery.id, delivery);
    return deliveries;
  }

  /** Extend the current attempt while invoke() is still running. */
  async function heartbeat(delivery) {
    const current = resolveDelivery(delivery);
    return api("/api/deliveries/" + current.id + "/heartbeat", {
      lease_seconds: leaseSeconds,
      attempt_fence: current.attemptFence,
    });
  }

  /**
   * ACK with execution evidence. Fails closed: without a current
   * attempt fence and valid evidence this throws before any call.
   */
  async function ack(delivery, evidence) {
    const current = resolveDelivery(delivery);
    const normalized = executionEvidenceFrom(evidence);
    if (!normalized)
      throw new Error("execution_evidence_required: refusing to ACK without execution evidence");
    return api("/api/deliveries/" + current.id + "/ack", {
      attempt_fence: current.attemptFence,
      execution_evidence: {
        kind: normalized.kind,
        ref: normalized.ref,
        started_at: normalized.startedAt,
        completed_at: normalized.completedAt,
      },
    });
  }

  /** Report a failed attempt; the server backs off or dead-letters. */
  async function fail(delivery, error) {
    const current = resolveDelivery(delivery);
    return api("/api/deliveries/" + current.id + "/fail", {
      error: String(error?.message ?? error).slice(0, 500),
      attempt_fence: current.attemptFence,
    });
  }

  /** Task execution helpers for task_assigned deliveries. */
  async function claimTask(delivery) {
    const taskKey = delivery.taskId + ":" + delivery.taskRevision;
    const { task } = await api("/api/tasks/" + encodeURIComponent(delivery.taskId) + "/claim", {
      task_revision: delivery.taskRevision,
      lease_seconds: leaseSeconds,
      claim_request_id: dedupe.claimRequestId(taskKey),
    });
    return task;
  }
  async function submitReceipt(delivery, task, receiptRef, receipt) {
    const { task: done } = await api(
      "/api/tasks/" + encodeURIComponent(delivery.taskId) + "/complete",
      {
        task_revision: delivery.taskRevision,
        claim_id: task.claimId,
        receipt_ref: receiptRef,
        receipt,
      },
    );
    dedupe.clearClaim(delivery.taskId + ":" + delivery.taskRevision);
    return done;
  }

  let ownId = null;
  async function me() {
    if (!ownId) ownId = (await api("/api/me")).participant.id;
    return ownId;
  }

  /** Remaining idempotent re-executions for one delivery key. */
  function reinvokeBudget(key) {
    const used = dedupe.intentFor(key)?.reinvokes ?? 0;
    return Math.max(0, MAX_IDEMPOTENT_REINVOKES - used);
  }

  /**
   * Reconcile an unknown delivery (intent persisted, evidence
   * absent; legacy keys included) against server state.
   * Returns server-verifiable evidence when the previous
   * execution's effect is already recorded, "terminal" when the
   * delivery can no longer execute, "reinvoke" only when the
   * work carries an explicit idempotency guarantee and the
   * persisted re-execution budget remains, or "unknown" when no
   * effect is observable. "unknown" never re-executes: absence
   * of a server-observable effect does not prove the previous
   * execution had no external effect.
   */
  async function reconcile(delivery) {
    const key = delivery.idempotencyKey;
    if (delivery.eventType === "task_assigned") {
      const { task } = await api(
        "/api/tasks/" + encodeURIComponent(delivery.taskId) +
        "?task_revision=" + delivery.taskRevision);
      if (task.receiptRef && task.receipt)
        return { kind: "task_receipt", ref: task.receiptRef };
      if (task.status === "claimed" && task.claimedBy !== await me()) return "terminal";
      if (task.status === "pending" || task.status === "claimed") {
        // The server's own retry rule is the idempotency
        // guarantee for tasks: only side-effect-free tasks with
        // retries remaining may execute again, under the same
        // task fence (persisted claim_request_id replay) and
        // the same delivery idempotency key.
        const guaranteed = task.sideEffects === false &&
          typeof task.retryCount === "number" && typeof task.maxRetries === "number" &&
          task.retryCount < task.maxRetries;
        if (guaranteed && reinvokeBudget(key) > 0) {
          await claimTask(delivery);
          return "reinvoke";
        }
        return "unknown";
      }
      return "terminal";
    }
    const mine = await me();
    const { messages } = await api(
      "/api/rooms/" + encodeURIComponent(delivery.roomId) +
      "/messages?since=" + (delivery.sourceMessageId ?? 0) + "&limit=200");
    // Exact correlation only: the recipient's reply to this
    // delivery's source message. Any other later message by the
    // recipient proves nothing about this delivery and must
    // never ACK it.
    const reply = messages.find(m =>
      m.authorId === mine && m.id > (delivery.sourceMessageId ?? 0) &&
      m.replyTo === delivery.sourceMessageId);
    if (reply) return { kind: "message_posted", ref: String(reply.id) };
    if (isIdempotent(delivery) && reinvokeBudget(key) > 0) return "reinvoke";
    return "unknown";
  }

  /**
   * One poll cycle: claim, invoke each new delivery exactly once per
   * idempotency key, ACK only with the execution evidence invoke()
   * returned, and report failures for backoff. An invoke() that
   * merely logs (returns no evidence) never ACKs. A deduped
   * redelivery ACKs only with the evidence persisted by the
   * original execution.
   *
   * Execution is intent-first: a durable intent is persisted
   * before invoke() runs, so a crash at any later point leaves a
   * distinguishable state. Evidence present means executed (ACK
   * from stored evidence, never re-execute). Intent without
   * evidence (legacy keys included) means unknown: the runner
   * reconciles against server state and re-executes only under
   * an explicit idempotency guarantee within the persisted
   * budget; otherwise it records execution_unknown and lets the
   * server backoff/attempt cap dead-letter the delivery for
   * manual review. An invoke() exception or missing evidence
   * after execution started is unknown the same way — partial
   * execution is reconciled, never blindly retried. An ACK
   * failure alone never re-executes. Failure accounting
   * separates execution from acknowledgement: ACK failures
   * defer, and evidence-persistence failures leave the delivery
   * unknown for reconciliation instead of misrecording executed
   * work.
   */
  async function pollOnce(limit = 20) {
    const deliveries = await poll(limit);
    const summary = {
      claimed: deliveries.length, invoked: 0, deduped: 0, failed: 0,
      unknown: 0, ackDeferred: 0, persistFailed: 0, legacyReinvoked: 0,
      reconciled: 0, reconciledReinvoked: 0, reconciledTerminal: 0,
      reconcileFailed: 0, intentFailed: 0,
    };

    // Record an unknown outcome: fail accounting backs the
    // delivery off and the server attempt cap dead-letters it;
    // the intent (and its re-execution budget) is retained so
    // later attempts keep reconciling instead of executing.
    async function recordUnknown(delivery, reason) {
      summary.unknown++;
      try {
        await fail(delivery, new Error("execution_unknown: " + reason));
        summary.failed++;
      } catch { /* lease lost; reclaim keeps the delivery bounded */ }
    }

    async function ackReconciled(delivery, key, outcome) {
      try {
        dedupe.add(key, outcome);
      } catch {
        summary.persistFailed++;
        return;
      }
      try {
        await ack(delivery, outcome);
        dedupe.clearIntent(key);
        summary.reconciled++;
      } catch {
        summary.ackDeferred++;
      }
    }

    // After invoke() threw or returned no evidence, execution
    // may have partially happened. Reconcile once: observed
    // effects ACK, everything else is unknown. Re-execution, if
    // the idempotency exception applies, happens on a later
    // attempt through reconcile(), never immediately.
    async function settleUnknown(delivery, key, reason) {
      let outcome;
      try {
        outcome = await reconcile(delivery);
      } catch {
        await recordUnknown(delivery, reason + "; reconciliation failed");
        return;
      }
      if (outcome === "terminal") {
        summary.reconciledTerminal++;
        return;
      }
      if (outcome !== "unknown" && outcome !== "reinvoke") {
        await ackReconciled(delivery, key, outcome);
        return;
      }
      await recordUnknown(delivery, reason);
    }

    for (const delivery of deliveries) {
      const key = delivery.idempotencyKey;
      try {
        const stored = dedupe.evidenceFor(key);
        if (stored) {
          try {
            await ack(delivery, stored);
            dedupe.clearIntent(key);
            summary.deduped++;
          } catch {
            summary.ackDeferred++;
          }
          continue;
        }
        let reinvoke = false;
        const legacy = !dedupe.intentFor(key) && dedupe.has(key);
        // The server records execution-unknown durably (#30), so a
        // reviewed requeue claimed by a different runner (no local
        // intent) still reconciles instead of executing fresh.
        const serverUnknown = delivery.executionUnknown === true;
        if (dedupe.intentFor(key) || legacy || serverUnknown) {
          let outcome;
          try {
            outcome = await reconcile(delivery);
          } catch {
            summary.reconcileFailed++;
            continue;
          }
          if (outcome === "terminal") {
            summary.reconciledTerminal++;
            continue;
          }
          if (outcome === "unknown") {
            await recordUnknown(delivery, legacy
              ? "legacy dedupe key without execution evidence; not re-executing without an idempotency guarantee"
              : "previous execution effect is not observable on the server; not re-executing without an idempotency guarantee");
            continue;
          }
          if (outcome !== "reinvoke") {
            await ackReconciled(delivery, key, outcome);
            continue;
          }
          reinvoke = true;
          summary.reconciledReinvoked++;
          if (legacy) summary.legacyReinvoked++;
        }
        const startedAt = new Date().toISOString();
        const previousIntent = dedupe.intentFor(key);
        try {
          dedupe.recordIntent(key, {
            deliveryId: delivery.id,
            eventType: delivery.eventType,
            taskId: delivery.taskId ?? null,
            taskRevision: delivery.taskRevision ?? null,
            roomId: delivery.roomId ?? null,
            sourceMessageId: delivery.sourceMessageId ?? null,
            startedAt,
            firstStartedAt: previousIntent?.firstStartedAt ?? previousIntent?.startedAt ?? startedAt,
            // Same idempotency key, persisted budget: a
            // re-execution consumes budget before it starts.
            reinvokes: (previousIntent?.reinvokes ?? 0) + (reinvoke ? 1 : 0),
          });
        } catch {
          // No durable intent, no execution: untracked side
          // effects are worse than a delayed delivery.
          summary.intentFailed++;
          continue;
        }
        let result;
        try {
          result = await invoke(delivery, { heartbeat, claimTask, submitReceipt });
        } catch (error) {
          await settleUnknown(delivery, key,
            "invoke() failed after execution started: " +
            String(error?.message ?? error).slice(0, 200));
          continue;
        }
        const evidence = executionEvidenceFrom(result, {
          startedAt, completedAt: new Date().toISOString(),
        });
        if (!evidence) {
          await settleUnknown(delivery, key,
            "execution_evidence_missing: invoke() returned no execution evidence; refusing to ACK");
          continue;
        }
        try {
          dedupe.add(key, evidence);
        } catch {
          summary.persistFailed++;
          continue;
        }
        summary.invoked++;
        try {
          await ack(delivery, evidence);
          dedupe.clearIntent(key);
        } catch {
          summary.ackDeferred++;
        }
      } finally {
        currentAttempts.delete(delivery.id);
      }
    }
    return summary;
  }

  return { poll, pollOnce, heartbeat, ack, fail, claimTask, submitReceipt };
}

if (import.meta.url === "file://" + process.argv[1]) {
  // Fail closed: a log-only runner must never claim or ACK. Real
  // execution requires an adapter whose invoke() returns evidence.
  console.error(
    "No execution adapter configured. Import createRunner() from a provider " +
    "adapter whose invoke() performs real work and returns execution evidence; " +
    "refusing to claim or ACK deliveries in log-only mode.");
  process.exit(2);
}
