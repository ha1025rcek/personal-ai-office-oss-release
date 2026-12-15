/**
 * Telegram approval flow (v0.8.0): an agent asks the human to approve
 * an action (e.g. posting a drafted Threads reply) and the human taps
 * [승인] / [재검토] / [거절] inline buttons in Telegram.
 *
 *   POST /api/approvals            agent/admin auth; creates a pending
 *                                  approval and sends the Telegram
 *                                  message with inline buttons
 *   GET  /api/approvals?status=..  list (requester or admin)
 *   GET  /api/approvals/:id        one approval (requester or admin)
 *   POST /telegram/webhook         Telegram callback_query receiver;
 *                                  verified with the webhook secret
 *   POST /api/telegram/setup-webhook
 *                                  admin only; the Worker calls
 *                                  setWebhook with its own bot token,
 *                                  so the human never re-enters it
 *
 * The webhook secret is derived from the bot token
 * (SHA-256 of "<bot token>:duet-room-webhook"), so no extra secret
 * has to be stored anywhere: setup-webhook computes it and hands it
 * to Telegram, and the webhook handler recomputes it to verify the
 * X-Telegram-Bot-Api-Secret-Token header. Rotating the bot token
 * rotates the webhook secret; just re-run setup-webhook.
 *
 * Decisions are one-shot: only a pending approval can be decided, so
 * double taps (or a replayed callback) never flip a decision.
 */

import { validateManifest } from "./os.js";
import { createTask, requireAgentWritesEnabled } from "./tasks.js";
import { hashToken } from "./auth.js";
import { RoomError } from "./errors.js";
import type { Env, Participant } from "./types.js";

export type ApprovalStatus = "pending" | "approved" | "rejected" | "review";

export interface Approval {
  id: string;
  kind: string;
  title: string;
  body: string;
  payload: unknown;
  status: ApprovalStatus;
  requestedBy: string;
  createdAt: string;
  decidedAt: string | null;
  /** Task approvals only: manifest deadline, assignee and queue state. */
  expiresAt: string | null;
  assignedAgentId: string | null;
  assignmentState: "actionable" | "expired" | "assigned" | "mapping_unavailable" | null;
}

interface ApprovalRow {
  id: string;
  kind: string;
  title: string;
  body: string;
  payload: string;
  status: ApprovalStatus;
  requested_by: string;
  telegram_message_id: number | null;
  created_at: string;
  decided_at: string | null;
  assigned_count?: number;
  mapping_live?: number;
}

/** Serialized payload cap; drafts belong in body, not megabytes of JSON. */
export const MAX_PAYLOAD_BYTES = 32 * 1024;

const DECISIONS: Record<string, { status: ApprovalStatus; label: string }> = {
  approve: { status: "approved", label: "✅ 승인됨" },
  review: { status: "review", label: "🔁 재검토 요청" },
  reject: { status: "rejected", label: "❌ 거절됨" },
};

function toApproval(row: ApprovalRow): Approval {
  let payload: unknown = null;
  try {
    payload = JSON.parse(row.payload);
  } catch {
    payload = null;
  }
  // Queue state for task approvals (#18): expired and already-assigned
  // approvals stay visible as history but leave the actionable queue.
  let expiresAt: string | null = null;
  let assignedAgentId: string | null = null;
  let assignmentState: Approval["assignmentState"] = null;
  if (row.kind === "task") {
    const manifest = (payload as { manifest?: Record<string, unknown> } | null)?.manifest;
    expiresAt = typeof manifest?.expires_at === "string" ? manifest.expires_at : null;
    assignedAgentId = typeof manifest?.assigned_agent_id === "string"
      ? manifest.assigned_agent_id : null;
    assignmentState = (row.assigned_count ?? 0) > 0
      ? "assigned"
      : expiresAt && Date.parse(expiresAt) <= Date.now()
        ? "expired"
        : row.mapping_live === 0
          ? "mapping_unavailable"
          : "actionable";
  }
  return {
    id: row.id,
    kind: row.kind,
    title: row.title,
    body: row.body,
    payload,
    status: row.status,
    requestedBy: row.requested_by,
    createdAt: row.created_at,
    decidedAt: row.decided_at,
    expiresAt,
    assignedAgentId,
    assignmentState,
  };
}

const ASSIGNED_COUNT =
  "(SELECT COUNT(*) FROM tasks WHERE approval_ref = approvals.id) AS assigned_count";
// Whether the approval's snapshotted mapping still binds the manifest's
// agent and registry revision to a live agent participant (#18).
const MAPPING_LIVE = `EXISTS (SELECT 1 FROM agent_mappings m
  JOIN participants p ON p.id = m.participant_id
  WHERE m.mapping_id = approvals.mapping_id
    AND m.agent_id = json_extract(approvals.payload, '$.manifest.assigned_agent_id')
    AND m.registry_revision = json_extract(approvals.payload, '$.manifest.registry_revision')
    AND p.kind = 'agent' AND p.deleted_at IS NULL) AS mapping_live`;

function telegramBase(env: Env): string {
  return (env.TELEGRAM_API_BASE ?? "https://api.telegram.org").replace(
    /\/+$/,
    "",
  );
}

/**
 * One Bot API call. Returns the parsed envelope, or null on failure.
 * Never logs the URL (it contains the bot token) or the raw error.
 */
async function telegramCall(
  env: Env,
  method: string,
  body: Record<string, unknown>,
): Promise<{ ok: boolean; result?: Record<string, unknown> } | null> {
  const token = env.TELEGRAM_BOT_TOKEN;
  if (!token) return null;
  try {
    const res = await fetch(`${telegramBase(env)}/bot${token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      console.error(
        `duet-room: Telegram ${method} failed with status ${res.status}.`,
      );
      return null;
    }
    return (await res.json().catch(() => null)) as {
      ok: boolean;
      result?: Record<string, unknown>;
    } | null;
  } catch {
    console.error(`duet-room: Telegram ${method} request failed.`);
    return null;
  }
}

/** Webhook secret derived from the bot token; never stored or logged. */
async function webhookSecret(env: Env): Promise<string | null> {
  if (!env.TELEGRAM_BOT_TOKEN) return null;
  return hashToken(`${env.TELEGRAM_BOT_TOKEN}:duet-room-webhook`);
}

function approvalText(title: string, body: string): string {
  // Telegram caps message text at 4096 chars; keep headroom for the
  // decision line appended after a tap.
  const text = `🛎 승인 요청: ${title}\n\n${body}`;
  const chars = [...text];
  return chars.length <= 3800 ? text : chars.slice(0, 3800).join("") + "…";
}

/**
 * Create a pending approval and send the Telegram button message.
 * Agents and the admin may request; other humans may not (the buttons
 * go to the admin's Telegram, so requests are agent work product).
 */
export async function createApproval(
  env: Env,
  participant: Participant,
  input: { kind?: unknown; title?: unknown; body?: unknown; payload?: unknown },
): Promise<{ approval: Approval; telegramSent: boolean }> {
  if (participant.kind !== "agent" && !participant.isAdmin) {
    throw new RoomError("승인 요청은 에이전트나 관리자만 만들 수 있어요.", 403);
  }
  const title = typeof input.title === "string" ? input.title.trim() : "";
  const body = typeof input.body === "string" ? input.body.trim() : "";
  if (!title || !body) {
    throw new RoomError(
      'Body must be JSON: { "title": "...", "body": "...", "kind"?: "...", "payload"?: {...} }',
    );
  }
  const kind =
    typeof input.kind === "string" && input.kind.trim()
      ? input.kind.trim().slice(0, 64)
      : "general";
  await requireAgentWritesEnabled(env, participant);
  const id = crypto.randomUUID();
  let payload = input.payload;
  let assignment: ReturnType<typeof validateManifest> | undefined;
  if (kind === "task") {
    // Bind this decision to the exact reviewed revision, location and retry budget.
    const fields = payload as Record<string, unknown> | undefined;
    const manifest = fields?.manifest;
    const ref = fields?.manifest_ref;
    const retries = fields?.max_retries ?? 0;
    if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)
      || typeof ref !== "string" || !ref || ref !== ref.trim() || ref.length > 2048 || /[\x00-\x1f\x7f]/.test(ref)
      || typeof retries !== "number" || !Number.isSafeInteger(retries) || retries < 0 || retries > 10) {
      throw new RoomError("Expected manifest, manifest_ref and nonnegative max_retries.");
    }
    assignment = validateManifest({ ...manifest, approval_ref: id });
    payload = {
      manifest: assignment,
      manifest_ref: ref, max_retries: retries,
    };
  }
  const payloadJson = JSON.stringify(payload ?? null);
  if (new TextEncoder().encode(payloadJson).length > MAX_PAYLOAD_BYTES) {
    throw new RoomError(
      `Approval payload exceeds ${MAX_PAYLOAD_BYTES} bytes.`,
      413,
    );
  }
  // Snapshot the current identity grant. Unmapped proposals may be reviewed
  // or rejected, but a future grant cannot confer execution authority on them.
  const inserted = await env.DB.prepare(
    `INSERT INTO approvals (id, kind, title, body, payload, status, requested_by, mapping_id)
     SELECT ?, ?, ?, ?, ?, 'pending', ?,
       (SELECT m.mapping_id FROM agent_mappings m JOIN participants p ON p.id = m.participant_id
         WHERE m.agent_id = ? AND m.registry_revision = ?
           AND p.kind = 'agent' AND p.deleted_at IS NULL)
     WHERE ? = 'human' OR EXISTS (
       SELECT 1 FROM system_flags WHERE key = 'agent_writes_enabled' AND value = '1'
     )`,
  ).bind(
    id, kind, title.slice(0, 200), body.slice(0, 8000), payloadJson, participant.id,
    assignment?.assigned_agent_id ?? null, assignment?.registry_revision ?? null, participant.kind,
  ).run();
  if (!inserted.meta.changes) throw new RoomError("Agent writes disabled.", 503);

  let telegramSent = false;
  const chatId = env.TELEGRAM_CHAT_ID;
  if (kind !== "task" && env.TELEGRAM_BOT_TOKEN && chatId) {
    const sent = await telegramCall(env, "sendMessage", {
      chat_id: chatId,
      text: approvalText(title, body),
      reply_markup: {
        inline_keyboard: [
          [
            { text: "✅ 승인", callback_data: `apv:approve:${id}` },
            { text: "🔁 재검토", callback_data: `apv:review:${id}` },
            { text: "❌ 거절", callback_data: `apv:reject:${id}` },
          ],
        ],
      },
    });
    const messageId = sent?.result?.message_id;
    if (sent?.ok && typeof messageId === "number") {
      telegramSent = true;
      await env.DB.prepare(
        `UPDATE approvals SET telegram_message_id = ? WHERE id = ?`,
      )
        .bind(messageId, id)
        .run();
    }
  }

  const approval = await getApproval(env, id);
  return { approval: approval!, telegramSent };
}

/**
 * Read one approval. With a viewer, only the requester or an admin may
 * read it — payloads hold work product (drafts, ids), so an invited
 * participant must not browse other agents' requests. Internal callers
 * (createApproval) omit the viewer.
 */
export async function getApproval(
  env: Env,
  id: string,
  viewer?: Participant,
): Promise<Approval | null> {
  const row = await env.DB.prepare(
    `SELECT *, ${ASSIGNED_COUNT}, ${MAPPING_LIVE} FROM approvals WHERE id = ?`,
  )
    .bind(id)
    .first<ApprovalRow>();
  if (!row) return null;
  if (viewer && !viewer.isAdmin && row.requested_by !== viewer.id) {
    throw new RoomError("다른 참여자의 승인 요청은 볼 수 없어요.", 403);
  }
  return toApproval(row);
}

/** List approvals visible to the viewer: own requests, or all for admin. */
export async function listApprovals(
  env: Env,
  viewer: Participant,
  status?: string,
  unassigned = false,
): Promise<Approval[]> {
  const valid: ApprovalStatus[] = ["pending", "approved", "rejected", "review"];
  const filter = valid.includes(status as ApprovalStatus) ? status : null;
  const scope = viewer.isAdmin ? "" : "requested_by = ?";
  if (unassigned && (!viewer.isAdmin || filter !== "approved")) {
    throw new RoomError("Approved tasks are available to administrators only.", 403);
  }
  const where = [scope, filter ? "status = ?" : "",
    // Actionable queue only (#18): expired manifests and approvals
    // whose snapshotted mapping is gone leave the unassigned list and
    // stay visible in history with their specific state.
    unassigned ? `kind = 'task' AND NOT EXISTS (SELECT 1 FROM tasks WHERE approval_ref = approvals.id)
      AND julianday(json_extract(payload, '$.manifest.expires_at')) > julianday('now')
      AND EXISTS (SELECT 1 FROM agent_mappings m JOIN participants p ON p.id = m.participant_id
        WHERE m.mapping_id = approvals.mapping_id
          AND m.agent_id = json_extract(approvals.payload, '$.manifest.assigned_agent_id')
          AND m.registry_revision = json_extract(approvals.payload, '$.manifest.registry_revision')
          AND p.kind = 'agent' AND p.deleted_at IS NULL)` : "",
  ].filter(Boolean).join(" AND ");
  const binds = [
    ...(viewer.isAdmin ? [] : [viewer.id]),
    ...(filter ? [filter] : []),
  ];
  const { results } = await env.DB.prepare(
    `SELECT *, ${ASSIGNED_COUNT}, ${MAPPING_LIVE} FROM approvals${where ? ` WHERE ${where}` : ""}
      ORDER BY created_at DESC LIMIT 100`,
  )
    .bind(...binds)
    .all<ApprovalRow>();
  return results.map(toApproval);
}

/**
 * Register this Worker's /telegram/webhook with Telegram, using the
 * bot token the Worker already holds. Admin only (checked by caller
 * via requireAdmin, and again here for safety).
 */
export async function setupTelegramWebhook(
  env: Env,
  participant: Participant,
  origin: string,
): Promise<{ ok: boolean; webhookUrl: string }> {
  if (!participant.isAdmin) {
    throw new RoomError("관리자만 웹훅을 설정할 수 있어요.", 403);
  }
  const secret = await webhookSecret(env);
  if (!secret || !env.TELEGRAM_CHAT_ID) {
    throw new RoomError(
      "TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID가 설정되지 않았어요.",
      503,
    );
  }
  const webhookUrl = `${origin}/telegram/webhook`;
  const res = await telegramCall(env, "setWebhook", {
    url: webhookUrl,
    secret_token: secret,
    allowed_updates: ["callback_query"],
  });
  if (!res?.ok) {
    throw new RoomError("텔레그램 setWebhook 호출이 실패했어요.", 502);
  }
  return { ok: true, webhookUrl };
}

/** Constant-time string compare (Workers crypto.subtle extension). */
function timingSafeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const aBytes = enc.encode(a);
  const bBytes = enc.encode(b);
  if (aBytes.length !== bBytes.length) return false;
  return (
    crypto.subtle as SubtleCrypto & {
      timingSafeEqual(x: ArrayBufferView, y: ArrayBufferView): boolean;
    }
  ).timingSafeEqual(aBytes, bBytes);
}

interface TelegramUpdate {
  callback_query?: {
    id: string;
    from?: { id?: number };
    message?: {
      message_id?: number;
      chat?: { id?: number };
      text?: string;
    };
    data?: string;
  };
}

/**
 * POST /telegram/webhook. Verifies the secret header, applies the
 * button decision (pending only), edits the Telegram message to show
 * the outcome with buttons removed, and answers the callback so the
 * button stops spinning. Always 200 for well-formed updates Telegram
 * should not retry; 401 only for a bad secret.
 */
export async function handleTelegramWebhook(
  env: Env,
  request: Request,
): Promise<Response> {
  const secret = await webhookSecret(env);
  const given = request.headers.get("x-telegram-bot-api-secret-token");
  if (!secret || !given || !timingSafeEqual(given, secret)) {
    return new Response(JSON.stringify({ error: "bad webhook secret" }), {
      status: 401,
      headers: { "content-type": "application/json" },
    });
  }

  const raw = await request.text().catch(() => "");
  if (new TextEncoder().encode(raw).length > 64 * 1024) {
    return new Response(JSON.stringify({ error: "update too large" }), {
      status: 413,
      headers: { "content-type": "application/json" },
    });
  }
  let update: TelegramUpdate | null = null;
  try {
    update = JSON.parse(raw) as TelegramUpdate;
  } catch {
    update = null;
  }
  const callback = update?.callback_query;
  const ok = () =>
    new Response(JSON.stringify({ ok: true }), {
      headers: { "content-type": "application/json" },
    });
  if (!callback) return ok(); // other update kinds: ack and ignore

  const answer = (text: string) =>
    telegramCall(env, "answerCallbackQuery", {
      callback_query_id: callback.id,
      text,
    });

  // Only the configured chat may decide. In a private chat the chat id
  // is the human's user id; check both the chat and the tapper.
  const chatId = String(callback.message?.chat?.id ?? "");
  const fromId = String(callback.from?.id ?? "");
  if (
    !env.TELEGRAM_CHAT_ID ||
    (chatId !== env.TELEGRAM_CHAT_ID && fromId !== env.TELEGRAM_CHAT_ID)
  ) {
    await answer("권한이 없어요.");
    return ok();
  }

  const match = /^apv:(approve|review|reject):([0-9a-f-]{36})$/.exec(
    callback.data ?? "",
  );
  if (!match) {
    await answer("알 수 없는 버튼이에요.");
    return ok();
  }
  const decision = DECISIONS[match[1]];
  const id = match[2];

  const row = await env.DB.prepare(`SELECT * FROM approvals WHERE id = ?`)
    .bind(id)
    .first<ApprovalRow>();
  if (!row) {
    await answer("승인 요청을 찾을 수 없어요.");
    return ok();
  }
  if (row.status !== "pending") {
    await answer("이미 처리된 요청이에요.");
    return ok();
  }

  const updated = await env.DB.prepare(
    `UPDATE approvals SET status = ?, decided_at = datetime('now')
      WHERE id = ? AND kind <> 'task' AND status = 'pending'`,
  )
    .bind(decision.status, id)
    .run();
  if (!updated.meta.changes) {
    await answer("이미 처리된 요청이에요.");
    return ok();
  }

  const messageId = callback.message?.message_id ?? row.telegram_message_id;
  if (messageId) {
    await telegramCall(env, "editMessageText", {
      chat_id: env.TELEGRAM_CHAT_ID,
      message_id: messageId,
      text: `${approvalText(row.title, row.body)}\n\n— ${decision.label}`,
      reply_markup: { inline_keyboard: [] },
    });
  }
  await answer(decision.label);
  return ok();
}

/** A task decision requires an authenticated owner viewing the full payload.
 * Telegram callbacks never confer task authority. */
export async function decideApproval(
  env: Env, actor: Participant, id: string, decision: unknown,
) {
  if (!actor.isAdmin || actor.kind !== "human") throw new RoomError("Human admin required.", 403);
  if (decision !== "approve" && decision !== "reject" && decision !== "review") {
    throw new RoomError("Expected approve, reject or review.");
  }
  const result = await env.DB.prepare(
    `UPDATE approvals SET status = ?, decided_by = ?, decided_at = datetime('now')
      WHERE id = ? AND status = 'pending'
        AND EXISTS (SELECT 1 FROM participants WHERE id = ? AND kind = 'human'
                    AND is_admin = 1 AND deleted_at IS NULL)
        AND (kind <> 'task' OR ? <> 'approve' OR EXISTS (
          SELECT 1 FROM agent_mappings m JOIN participants p ON p.id = m.participant_id
           WHERE m.mapping_id = approvals.mapping_id AND p.kind = 'agent' AND p.deleted_at IS NULL
             AND m.agent_id = json_extract(approvals.payload, '$.manifest.assigned_agent_id')
             AND m.registry_revision = json_extract(approvals.payload, '$.manifest.registry_revision')
             AND julianday(json_extract(approvals.payload, '$.manifest.expires_at')) > julianday('now')
        ))`,
  ).bind(DECISIONS[decision].status, actor.id, id, actor.id, decision).run();
  if (!result.meta.changes) {
    // Name the specific blocker (#18) instead of one generic failure.
    // Diagnosis only shapes the response; the guarded UPDATE above
    // remains authoritative.
    const current = await getApproval(env, id, actor).catch(() => null);
    if (!current) throw new RoomError("No such approval.", 404, "approval_not_found");
    if (current.status !== "pending")
      throw new RoomError(`Approval already decided (${current.status}).`, 409, "already_decided");
    if (decision === "approve" && current.assignmentState === "expired")
      throw new RoomError(
        `Approval ${id} expired at ${current.expiresAt}. Expired approvals are never reassigned; create a fresh approval.`,
        409, "manifest_expired");
    if (decision === "approve" && current.assignmentState === "mapping_unavailable")
      throw new RoomError(
        "The agent mapping snapshotted by this approval is no longer available.",
        409, "mapping_unavailable");
    throw new RoomError("Approval unavailable or already decided.", 409, "approval_unavailable");
  }
  return getApproval(env, id, actor);
}

/**
 * One action for approve + assign (#18). The decision lands first as
 * an explicit recoverable state; assignment then runs through the
 * idempotent createTask, so a retry after a lost response returns the
 * same task as success instead of a generic failure. Assignment only
 * ever happens for the exact approved payload and scope.
 */
export async function approveAndAssign(env: Env, actor: Participant, id: string) {
  const before = await getApproval(env, id, actor);
  if (!before) throw new RoomError("No such approval.", 404, "approval_not_found");
  if (before.kind !== "task") {
    return { approval: await decideApproval(env, actor, id, "approve"), task: null };
  }
  if (before.assignmentState === "expired") {
    throw new RoomError(
      `Approval ${id} expired at ${before.expiresAt}. Expired approvals are never reassigned; create a fresh approval.`,
      409, "manifest_expired",
    );
  }
  if (before.assignmentState === "mapping_unavailable") {
    throw new RoomError(
      "The agent mapping snapshotted by this approval is no longer available.",
      409, "mapping_unavailable",
    );
  }
  const decided = before.status === "pending"
    ? await decideApproval(env, actor, id, "approve")
    : before.status === "approved"
      ? before
      : (() => { throw new RoomError(`Approval ${id} is ${before.status} and cannot be assigned.`, 409); })();
  if (!decided) throw new RoomError("Approval unavailable or already decided.", 409);
  const approval = decided;
  const task = await createTask(
    env, actor, approval.payload as Record<string, unknown>,
  );
  return { approval: (await getApproval(env, id, actor))!, task };
}
