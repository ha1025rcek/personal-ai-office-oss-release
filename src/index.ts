/**
 * duet-room Worker entry point.
 *
 * Routes:
 *   GET  /                                browser chat UI for the human
 *   GET  /health                          liveness, no auth
 *   POST /mcp                             MCP (streamable HTTP), bearer auth
 *   POST /t/<token>/mcp                   MCP, token-in-URL fallback
 *   GET  /api/rooms                       REST mirror of the MCP tools,
 *   GET  /api/rooms/:id/messages          for clients that speak plain HTTP
 *   POST /api/rooms/:id/messages          (the Muse client in client/)
 *   GET  /api/rooms/:id/status
 *   GET  /api/rooms/:id/sync              incremental poll: new messages
 *                                         + reactions/pin state
 *   GET  /api/rooms/:id/pulse             activity metadata only
 *                                         (counts/last id/sender/mentions/time),
 *                                         gated by the PULSE_KEY secret
 *                                         (x-pulse-key header or ?k=;
 *                                         404 without it / when unset)
 *   GET  /api/rooms/:id/tags              hashtag counts in the room
 *   POST /api/rooms/:id/read              advance my read receipt
 *   POST /api/rooms/:id/pin               admin: pin notice { message_id }
 *   DELETE /api/rooms/:id/pin             admin: unpin notice
 *   POST /api/rooms/:id/messages/:mid/reactions    react { emoji }
 *   DELETE /api/rooms/:id/messages/:mid/reactions  remove my reaction
 *   POST /api/rooms/:id/files             upload one file (multipart)
 *   GET  /api/files/:id                   download (auth + room member)
 *   POST /api/files/cleanup               admin: delete expired
 *                                         unattached uploads
 *   (messages GET accepts ?tag= and ?q= filters; POST accepts reply_to,
 *    attachment_ids from the upload route, and structured mention_ids)
 *   GET  /api/proposals                   planning proposals (operator:
 *                                         all; others: own only). Never
 *                                         executable, never claimable
 *   POST /api/proposals                   operator-only registration;
 *                                         AI creation fail-closed until
 *                                         membership + scoped policy
 *   GET  /api/pool                        pull pool (Task Pool step 3)
 *   POST /api/pool                        operator: register pool work
 *   GET  /api/pool/:workKey               one pool revision (?task_revision=)
 *   POST /api/pool/executors              operator: server-side executor facts
 *   POST /api/pool/authorizations         operator: grant/revoke authority
 *   POST /api/pool/delegations            operator: proxy delegation from a
 *                                         human-approved delegation approval
 *   POST /api/pool/delegations/:id        operator: revoke that delegation
 *   POST /api/pool/:workKey/preview       read-only eligibility preview
 *                                         (non-authoritative; claim decides)
 *   POST /api/pool/:workKey/claim         atomic eligible claim (flag-gated:
 *                                         pool_claims_enabled, default 0)
 *   POST /api/pool/:workKey/heartbeat     renew lease (claim_id + generation)
 *   POST /api/pool/:workKey/complete      complete (claim_id + generation)
 *   POST /api/pool/:workKey/release       release; unknown side effects block
 *   POST /api/pool/:workKey/cancel        operator: cancel offered work
 *   POST /api/pool/:workKey/resolve       operator: blocked -> pending/failed
 *   GET  /api/deliveries                  my outbox deliveries (?status=)
 *   POST /api/deliveries/claim            claim my pending deliveries
 *   POST /api/deliveries/:id/ack          acknowledge receipt
 *   POST /api/deliveries/:id/heartbeat    extend my delivery lease
 *   POST /api/deliveries/:id/fail         report a failed attempt
 *   GET  /api/deliveries/alerts           operator: dead-letter alerts
 *   POST /api/deliveries/alerts/:id/resolve-unknown
 *                                         operator: resolve unknown alert
 *   POST /api/deliveries/:id/requeue      operator: reviewed requeue
 *   POST /api/approvals                   agent/admin: approval request
 *                                         -> Telegram [승인][재검토][거절]
 *   GET  /api/approvals?status=pending    list (requester or admin)
 *   GET  /api/approvals/:id               one (requester or admin)
 *   POST /api/telegram/setup-webhook      admin: register webhook
 *   POST /telegram/webhook                Telegram button callbacks
 *                                         (secret-header verified)
 *   GET  /api/me                          who am I (id, kind, isAdmin)
 *   GET  /api/participants                admin only: list participants
 *   POST /api/participants                admin only: invite (token once)
 *   PATCH /api/participants/:id           admin or self: rename
 *                                         { display_name?, aliases? }
 *   DELETE /api/participants/:id          admin only: remove participant
 *
 * The MCP and REST surfaces share src/rooms.ts and the same token auth, so
 * an agent behaves identically whichever door it comes through.
 */

import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  approveAndAssign,
  decideApproval,
  createApproval,
  getApproval,
  handleTelegramWebhook,
  listApprovals,
  setupTelegramWebhook,
} from "./approvals.js";
import { z } from "zod";
import { purgeHistory } from "./retention.js";
import { toOSProposals } from "./os.js";
import { browserAuth, createBrowserSession, SESSION_PATH } from "./browser.js";
import { authenticate, issueTaskSession } from "./auth.js";
import { cleanupUnattachedFiles, downloadFile, uploadFile } from "./files.js";
import { buildMcpServer } from "./mcp.js";
import { notifyDeadLetterAlerts, notifyMention, sendDeadLetterAlerts } from "./notify.js";
import {
  createParticipant,
  deleteParticipant,
  listParticipants,
  requireAdmin,
  suggestParticipantName,
  updateParticipant,
} from "./participants.js";
import {
  listRooms,
  listTags,
  markRead,
  pinMessage,
  reactToMessage,
  readMessages,
  RoomError,
  roomPulse,
  roomStatus,
  sendMessage,
  syncRoom,
} from "./rooms.js";
import {
  emergencyStop, listAgentMappings, setAgentMapping, publishTask,
  cancelTask,
  claimTask,
  completeTask,
  createTask,
  getTask,
  listFlags,
  listTasks,
  recoverExpiredLeases,
  renewTask,
  setFlag,
} from "./tasks.js";
import {
  ackDelivery,
  claimDeliveries,
  dispatchOnce,
  heartbeatDelivery,
  listDeliveries,
  listDeliveryAlerts,
  reportDeliveryFailure,
  requeueDelivery,
  resolveUnknownAlert,
} from "./dispatch.js";
import { createProposal, listProposals } from "./proposals.js";
import {
  cancelPoolTask,
  claimPoolTask,
  completePoolTask,
  getPoolTask,
  grantPoolAuthorization,
  grantPoolDelegation,
  heartbeatPoolTask,
  listPoolTasks,
  previewPoolEligibility,
  registerPoolExecutor,
  registerPoolQuotaPolicy,
  registerPoolQuotaSnapshot,
  registerPoolTask,
  releasePoolTask,
  resolvePoolTask,
  revokePoolDelegation,
} from "./pool.js";
import type { Env, Participant } from "./types.js";
import { VERSION } from "./version.js";
import { chatPageResponse } from "./web.js";
import {
  createOAuthProvider,
  handleAuthorize,
  listOAuthBindings,
  enforceOAuthScope,
  participantFromProps,
  revokeOAuthBindings,
  type OAuthAuthFacts,
  type OAuthProps,
} from "./oauth.js";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: {
      "content-type": "application/json",
      // Mobile WebKit heuristically caches GET JSON without this, which
      // makes polling return stale messages and the chat look frozen.
      "cache-control": "no-store",
    },
  });
}

/** JSON request-body cap for REST routes (file upload has its own 10MB). */
const MAX_JSON_BODY_BYTES = 64 * 1024;

/**
 * Parse a JSON body with a size cap. Returns null on invalid JSON (the
 * route then reports its expected shape); throws RoomError 413 when the
 * body is over the cap, checked via Content-Length first and again on
 * the actual bytes (chunked bodies may not declare a length).
 */
async function readJsonBody<T>(request: Request): Promise<T | null> {
  const declared = Number(request.headers.get("content-length") ?? 0);
  if (declared > MAX_JSON_BODY_BYTES) {
    throw new RoomError(
      `Request body exceeds ${MAX_JSON_BODY_BYTES} bytes.`,
      413,
    );
  }
  if (!request.body) return null;
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > MAX_JSON_BODY_BYTES) {
      void reader.cancel().catch(() => {});
      throw new RoomError("Request body too large.", 413);
    }
    text += decoder.decode(value, { stream: true });
  }
  text += decoder.decode();
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

async function objectBody(request: Request): Promise<Record<string, unknown>> {
  const body = await readJsonBody<Record<string, unknown>>(request);
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new RoomError("Expected JSON object.");
  return body;
}

/** Constant-time-ish secret comparison (lengths may differ). */
function secretEquals(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.length !== bb.length) return false;
  try {
    return crypto.subtle.timingSafeEqual(ab, bb);
  } catch {
    let diff = 0;
    for (let i = 0; i < ab.length; i++) diff |= ab[i] ^ bb[i];
    return diff === 0;
  }
}

function unauthorized(): Response {
  return json(
    {
      error:
        "Missing or unknown bearer token. Send 'Authorization: Bearer <token>' ",
    },
    401,
  );
}

/** Handle one stateless MCP request for an authenticated participant. */
async function handleMcp(
  env: Env,
  participant: Participant,
  request: Request,
  ctx: ExecutionContext,
): Promise<Response> {
  // No sessionIdGenerator => stateless mode. enableJsonResponse keeps this
  // request/response only; duet-room tools never push server-initiated
  // messages (agents poll with cursors instead).
  // Agent naming: an MCP initialize carries clientInfo ({name,
  // title?, version}). For an agent still on a generic default name,
  // keep a personal-looking client name as a *suggestion* the admin
  // confirms in the naming popup — never an automatic rename.
  if (request.method === "POST") {
    const body = await readJsonBody(request);
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new RoomError("Expected JSON-RPC object.");
    const headers = new Headers(request.headers);
    headers.delete("content-length");
    request = new Request(request.url, { method: "POST", headers, body: JSON.stringify(body) });
  }
  if (participant.needsNaming) {
    try {
      const body = (await request.clone().json()) as {
        method?: unknown;
        params?: { clientInfo?: { name?: unknown; title?: unknown } };
      } | null;
      if (body?.method === "initialize" && body.params?.clientInfo) {
        const { name, title } = body.params.clientInfo;
        ctx.waitUntil(
          suggestParticipantName(env, participant, name, title).catch(
            () => {},
          ),
        );
      }
    } catch {
      // Not JSON / not initialize: nothing to suggest.
    }
  }
  const transport = new WebStandardStreamableHTTPServerTransport({
    enableJsonResponse: true,
  });
  const server = buildMcpServer(env, participant, ctx);
  await server.connect(transport);
  try {
    return await transport.handleRequest(request);
  } finally {
    await server.close().catch(() => {});
  }
}

/** REST mirror of the MCP tools. */
async function handleApi(
  env: Env,
  participant: Participant,
  request: Request,
  url: URL,
  ctx: ExecutionContext,
): Promise<Response> {
  const parts = url.pathname.split("/").filter(Boolean); // ['api', 'rooms', ...]

  if (parts.length === 2 && parts[1] === "me" && request.method === "GET") {
    return json({ participant });
  }

  if (url.pathname === "/api/task-session") {
    if (request.method === "POST") {
      const session = await issueTaskSession(env, participant, request);
      if (!session) throw new RoomError("Task sessions unavailable.", 403);
      return json(session, 201);
    }
    if (request.method === "DELETE") {
      await env.DB.prepare("DELETE FROM task_sessions WHERE participant_id = ?").bind(participant.id).run();
      return json({ ok: true });
    }
  }
  if (parts.length === 4 && parts[1] === "approvals" && parts[3] === "decision"
      && request.method === "POST") {
    const { decision, assign } = await objectBody(request);
    if (decision === "approve" && assign === true) {
      return json(await approveAndAssign(env, participant, parts[2]));
    }
    return json({ approval: await decideApproval(env, participant, parts[2], decision) });
  }
  if (parts.length === 3 && parts[1] === "admin") {
    requireAdmin(participant);
    if (parts[2] === "mappings" && request.method === "GET") {
      return json({ mappings: await listAgentMappings(env, participant) });
    }
    if (parts[2] === "oauth-bindings" && request.method === "GET") {
      return json({ bindings: await listOAuthBindings(env) });
    }
    if (request.method === "POST") {
      if (parts[2] === "stop") return json({ flags: await emergencyStop(env, participant) });
      if (parts[2] === "mappings") {
        return json({ mapping: await setAgentMapping(env, participant, await objectBody(request)) });
      }
      if (parts[2] === "retention") return json(await purgeHistory(env, participant, await objectBody(request)));
      if (parts[2] === "oauth-bindings") {
        const revoked = await revokeOAuthBindings(env, participant, await objectBody(request));
        return json({ revoked });
      }
    }
  }
  if (parts.length === 4 && parts[1] === "tasks" && parts[3] === "proposals"
      && request.method === "GET") {
    requireAdmin(participant);
    const revision = Number(url.searchParams.get("task_revision"));
    const task = await getTask(env, participant, decodeURIComponent(parts[2]), revision);
    if (!task.publishedAt) throw new RoomError("Publication required.", 409);
    return json({ proposals: await toOSProposals(task.manifest, task.receipt) });
  }

  if (parts.length === 2 && parts[1] === "approvals") {
    if (request.method === "POST") {
      const payload = (await readJsonBody(request)) as {
        kind?: unknown;
        title?: unknown;
        body?: unknown;
        payload?: unknown;
      } | null;
      if (!payload) {
        throw new RoomError(
          'Body must be JSON: { "title": "...", "body": "..." }',
        );
      }
      const created = await createApproval(env, participant, payload);
      return json(created, 201);
    }
    if (request.method === "GET") {
      return json({
        approvals: await listApprovals(
          env,
          participant,
          url.searchParams.get("status") ?? undefined,
          url.searchParams.get("unassigned") === "1",
        ),
      });
    }
  }

  if (
    parts.length === 3 &&
    parts[1] === "approvals" &&
    request.method === "GET"
  ) {
    const approval = await getApproval(env, decodeURIComponent(parts[2]), participant);
    if (!approval) {
      return json({ error: "No such approval." }, 404);
    }
    return json({ approval });
  }

  if (
    parts.length === 3 &&
    parts[1] === "telegram" &&
    parts[2] === "setup-webhook" &&
    request.method === "POST"
  ) {
    requireAdmin(participant);
    return json(await setupTelegramWebhook(env, participant, url.origin));
  }

  if (parts.length === 2 && parts[1] === "participants") {
    requireAdmin(participant);
    if (request.method === "GET") {
      return json({ participants: await listParticipants(env) });
    }
    if (request.method === "POST") {
      const payload = (await readJsonBody(request)) as {
        id?: unknown;
        display_name?: unknown;
        kind?: unknown;
        aliases?: unknown;
      } | null;
      if (!payload) {
        throw new RoomError(
          'Body must be JSON: { "display_name": "...", "kind": "human" | "agent", "id"?: "slug" }',
        );
      }
      // The plaintext token is returned exactly once, here. Never log it.
      const created = await createParticipant(env, {
        id: payload.id,
        displayName: payload.display_name,
        kind: payload.kind,
        aliases: payload.aliases,
      });
      return json(created, 201);
    }
  }

  if (
    parts.length === 3 &&
    parts[1] === "participants" &&
    request.method === "PATCH"
  ) {
    const payload = (await readJsonBody(request)) as {
      display_name?: unknown;
      displayName?: unknown;
      aliases?: unknown;
    } | null;
    if (!payload) {
      throw new RoomError(
        'Body must be JSON: { "display_name"?: "...", "aliases"?: ["..."] }',
      );
    }
    const updated = await updateParticipant(
      env,
      participant,
      decodeURIComponent(parts[2]),
      {
        displayName: payload.display_name ?? payload.displayName,
        aliases: payload.aliases,
      },
    );
    return json({ participant: updated });
  }

  if (
    parts.length === 3 &&
    parts[1] === "participants" &&
    request.method === "DELETE"
  ) {
    requireAdmin(participant);
    await deleteParticipant(env, participant, decodeURIComponent(parts[2]));
    return json({ ok: true });
  }

  if (parts.length === 3 && parts[1] === "admin" && parts[2] === "flags") {
    requireAdmin(participant);
    if (request.method === "GET") {
      return json({ flags: await listFlags(env) });
    }
    if (request.method === "POST") {
      const payload = (await readJsonBody(request)) as {
        key?: unknown;
        value?: unknown;
      } | null;
      if (!payload) throw new RoomError('Body must be JSON: { "key": "...", "value": 0|1 }');
      return json({ flags: await setFlag(env, payload.key, payload.value) });
    }
  }

  // Planning proposals only: no claim/convert route exists, and
  // registration grants no execution authority (see proposals.ts).
  if (parts.length === 2 && parts[1] === "proposals") {
    if (request.method === "GET") {
      return json({ proposals: await listProposals(env, participant) });
    }
    if (request.method === "POST") {
      const payload = await objectBody(request);
      return json(
        { proposal: await createProposal(env, participant, payload) }, 201);
    }
  }

  // Task Pool step 3: the pull pool. Registration of work, executor
  // facts, authorization and delegation is operator-only and grants no
  // execution by itself; claim/lease transitions stay behind
  // pool_claims_enabled (default 0) and fail closed with 503.
  if (parts[1] === "pool") {
    if (parts.length === 2) {
      if (request.method === "GET") {
        return json({ tasks: await listPoolTasks(env, participant) });
      }
      if (request.method === "POST") {
        return json({ task: await registerPoolTask(env, participant, await objectBody(request)) }, 201);
      }
    }
    if (parts.length === 3 && request.method === "POST") {
      if (parts[2] === "executors") {
        return json({ executor: await registerPoolExecutor(env, participant, await objectBody(request)) }, 201);
      }
      if (parts[2] === "quota-policies") {
        return json({ policy: await registerPoolQuotaPolicy(env, participant, await objectBody(request)) }, 201);
      }
      if (parts[2] === "quota-snapshots") {
        return json({ snapshot: await registerPoolQuotaSnapshot(env, participant, await objectBody(request)) }, 201);
      }
      if (parts[2] === "authorizations") {
        return json({ authorization: await grantPoolAuthorization(env, participant, await objectBody(request)) });
      }
      if (parts[2] === "delegations") {
        return json({ delegation: await grantPoolDelegation(env, participant, await objectBody(request)) }, 201);
      }
    }
    if (parts.length === 4 && parts[2] === "delegations" && request.method === "POST") {
      return json({ delegation: await revokePoolDelegation(
        env, participant, decodeURIComponent(parts[3])) });
    }
    if (parts.length === 3 && request.method === "GET") {
      const revision = url.searchParams.get("task_revision");
      return json({
        task: await getPoolTask(env, participant, decodeURIComponent(parts[2]),
          revision ? Number(revision) : undefined),
      });
    }
    if (parts.length === 4 && request.method === "POST") {
      const workKey = decodeURIComponent(parts[2]);
      const action = parts[3];
      const payload = await objectBody(request);
      if (action === "preview") {
        return json({ preview: await previewPoolEligibility(env, participant, workKey, payload) });
      }
      if (action === "claim") {
        return json({ task: await claimPoolTask(env, participant, workKey, payload) });
      }
      if (action === "heartbeat") {
        return json({ task: await heartbeatPoolTask(env, participant, workKey, payload) });
      }
      if (action === "complete") {
        return json({ task: await completePoolTask(env, participant, workKey, payload) });
      }
      if (action === "release") {
        return json({ task: await releasePoolTask(env, participant, workKey, payload) });
      }
      if (action === "cancel") {
        return json({ task: await cancelPoolTask(env, participant, workKey, payload) });
      }
      if (action === "resolve") {
        return json({ task: await resolvePoolTask(env, participant, workKey, payload) });
      }
    }
  }

  if (parts.length === 2 && parts[1] === "tasks") {
    if (request.method === "GET") {
      return json({ tasks: await listTasks(env, participant) });
    }
    if (request.method === "POST") {
      const payload = (await readJsonBody(request)) as Record<string, unknown> | null;
      if (!payload) throw new RoomError("Body must be JSON task fields.");
      return json({ task: await createTask(env, participant, payload) }, 201);
    }
  }

  if (parts.length === 3 && parts[1] === "tasks" && request.method === "GET") {
    const rev = url.searchParams.get("task_revision");
    return json({
      task: await getTask(
        env, participant,
        decodeURIComponent(parts[2]),
        rev ? Number(rev) : undefined,
      ),
    });
  }

  if (parts.length === 4 && parts[1] === "tasks" && request.method === "POST") {
    const taskId = decodeURIComponent(parts[2]);
    const action = parts[3];
    const payload = await objectBody(request);
    if (action === "publish") {
      return json({ task: await publishTask(env, participant, taskId, payload) });
    }
    if (action === "claim") {
      return json({ task: await claimTask(env, participant, taskId, payload) });
    }
    if (action === "renew") {
      return json({ task: await renewTask(env, participant, taskId, payload) });
    }
    if (action === "complete") {
      return json({ task: await completeTask(env, participant, taskId, payload) });
    }
    if (action === "cancel") {
      return json({ task: await cancelTask(env, participant, taskId, payload) });
    }
  }

  if (parts.length === 2 && parts[1] === "rooms" && request.method === "GET") {
    return json({ rooms: await listRooms(env, participant) });
  }

  // Delivery outbox: runners claim their own pending deliveries,
  // heartbeat the lease, ack receipt or report a failure. Delivery
  // proves receipt only; task execution stays on the task endpoints.
  if (parts.length === 2 && parts[1] === "deliveries" && request.method === "GET") {
    return json({
      deliveries: await listDeliveries(
        env,
        participant,
        url.searchParams.get("status") ?? undefined,
      ),
    });
  }
  if (parts.length === 3 && parts[1] === "deliveries" && parts[2] === "alerts"
      && request.method === "GET") {
    return json({ alerts: await listDeliveryAlerts(env, participant) });
  }
  if (parts.length === 3 && parts[1] === "deliveries" && parts[2] === "claim"
      && request.method === "POST") {
    const payload = await objectBody(request);
    const deliveries = await claimDeliveries(env, {
      recipientId: participant.id,
      owner: participant.id,
      limit: payload.limit,
      leaseSeconds: payload.lease_seconds,
    });
    // A claim pass can dead-letter expired attempts; prompt the
    // minimal-metadata alert sends without blocking the claim.
    notifyDeadLetterAlerts(env, ctx);
    return json({ deliveries });
  }
  if (parts.length === 5 && parts[1] === "deliveries" && parts[2] === "alerts"
      && parts[4] === "resolve-unknown" && request.method === "POST") {
    const alertId = Number(parts[3]);
    if (!Number.isInteger(alertId) || alertId <= 0) {
      throw new RoomError("Alert id must be a positive integer.");
    }
    return json(await resolveUnknownAlert(
      env, participant, alertId, await objectBody(request)));
  }
  if (parts.length === 4 && parts[1] === "deliveries" && request.method === "POST") {
    const deliveryId = Number(parts[2]);
    if (!Number.isInteger(deliveryId) || deliveryId <= 0) {
      throw new RoomError("Delivery id must be a positive integer.");
    }
    if (parts[3] === "ack") {
      return json({
        delivery: await ackDelivery(env, participant, deliveryId, await objectBody(request)),
      });
    }
    if (parts[3] === "heartbeat") {
      return json({
        delivery: await heartbeatDelivery(env, participant, deliveryId, await objectBody(request)),
      });
    }
    if (parts[3] === "fail") {
      const delivery = await reportDeliveryFailure(
        env, participant, deliveryId, await objectBody(request));
      if (delivery.status === "dead") notifyDeadLetterAlerts(env, ctx);
      return json({ delivery });
    }
    if (parts[3] === "requeue") {
      return json({
        delivery: await requeueDelivery(env, participant, deliveryId, await objectBody(request)),
      });
    }
  }

  if (
    parts.length === 3 &&
    parts[1] === "files" &&
    parts[2] === "cleanup" &&
    request.method === "POST"
  ) {
    requireAdmin(participant);
    return json(await cleanupUnattachedFiles(env));
  }

  if (parts.length === 3 && parts[1] === "files" && request.method === "GET") {
    return downloadFile(env, participant, decodeURIComponent(parts[2]));
  }

  if (parts.length === 4 && parts[1] === "rooms") {
    const roomId = decodeURIComponent(parts[2]);
    const action = parts[3];

    if (action === "messages" && request.method === "GET") {
      return json(
        await readMessages(env, participant, roomId, {
          since: Number(url.searchParams.get("since") ?? 0),
          limit: Number(url.searchParams.get("limit") ?? 50),
          tag: url.searchParams.get("tag") ?? undefined,
          query: url.searchParams.get("q") ?? undefined,
        }),
      );
    }
    if (action === "messages" && request.method === "POST") {
      const parsed = z.strictObject({
        text: z.string().optional(),
        reply_to: z.number().nullable().optional(),
        replyTo: z.number().nullable().optional(),
        attachment_ids: z.array(z.string()).optional(),
        attachmentIds: z.array(z.string()).optional(),
        client_msg_id: z.string().optional(),
        clientMsgId: z.string().optional(),
        mention_ids: z.array(z.string()).max(50).optional(),
        mentionIds: z.array(z.string()).max(50).optional(),
      }).safeParse(await readJsonBody(request));
      if (!parsed.success) throw new RoomError("Invalid message payload.");
      const payload = parsed.data;
      if (("reply_to" in payload && "replyTo" in payload) ||
          ("attachment_ids" in payload && "attachmentIds" in payload) ||
          ("mention_ids" in payload && "mentionIds" in payload) ||
          ("client_msg_id" in payload && "clientMsgId" in payload)) {
        throw new RoomError("Use only one spelling of each message field.");
      }
      const sent = await sendMessage(
        env,
        participant,
        roomId,
        payload.text ?? "",
        payload.reply_to ?? payload.replyTo,
        payload.attachment_ids ?? payload.attachmentIds,
        payload.client_msg_id ?? payload.clientMsgId,
        payload.mention_ids ?? payload.mentionIds,
      );
      if (!sent.duplicate) notifyMention(env, ctx, sent);
      return json({ sent }, sent.duplicate ? 200 : 201);
    }
    if (action === "files" && request.method === "POST") {
      const form = await request.formData().catch(() => null);
      const file = form?.get("file") as File | string | null | undefined;
      if (!file || typeof file === "string") {
        throw new RoomError(
          'multipart/form-data로 파일 하나를 "file" 필드에 넣어주세요.',
        );
      }
      const uploaded = await uploadFile(env, participant, roomId, file);
      return json({ file: uploaded }, 201);
    }
    if (action === "status" && request.method === "GET") {
      return json(await roomStatus(env, participant, roomId));
    }
    if (action === "sync" && request.method === "GET") {
      return json(
        await syncRoom(
          env,
          participant,
          roomId,
          Number(url.searchParams.get("since") ?? 0),
          Number(url.searchParams.get("limit") ?? 200),
        ),
      );
    }
    if (action === "tags" && request.method === "GET") {
      return json({ tags: await listTags(env, participant, roomId) });
    }
    if (action === "read" && request.method === "POST") {
      const payload = (await readJsonBody(request)) as {
        message_id?: unknown;
        messageId?: unknown;
      } | null;
      const messageId = payload?.message_id ?? payload?.messageId;
      if (typeof messageId !== "number") {
        throw new RoomError('Body must be JSON: { "message_id": 123 }');
      }
      return json(await markRead(env, participant, roomId, messageId));
    }
    if (action === "pin" && request.method === "POST") {
      const payload = (await readJsonBody(request)) as {
        message_id?: unknown;
        messageId?: unknown;
      } | null;
      const messageId = payload?.message_id ?? payload?.messageId;
      if (typeof messageId !== "number") {
        throw new RoomError('Body must be JSON: { "message_id": 123 }');
      }
      return json(await pinMessage(env, participant, roomId, messageId));
    }
    if (action === "pin" && request.method === "DELETE") {
      return json(await pinMessage(env, participant, roomId, null));
    }
  }

  // /api/rooms/:id/messages/:messageId/reactions
  if (
    parts.length === 6 &&
    parts[1] === "rooms" &&
    parts[3] === "messages" &&
    parts[5] === "reactions"
  ) {
    const roomId = decodeURIComponent(parts[2]);
    const messageId = Number(parts[4]);
    if (!Number.isInteger(messageId) || messageId <= 0) {
      throw new RoomError("Message id must be a positive integer.");
    }
    if (request.method === "POST") {
      const payload = (await readJsonBody(request)) as {
        emoji?: unknown;
      } | null;
      if (typeof payload?.emoji !== "string") {
        throw new RoomError('Body must be JSON: { "emoji": "❤️" }');
      }
      return json(
        await reactToMessage(env, participant, roomId, messageId, payload.emoji),
      );
    }
    if (request.method === "DELETE") {
      return json(
        await reactToMessage(env, participant, roomId, messageId, null),
      );
    }
  }

  return json({ error: `No such route: ${request.method} ${url.pathname}` }, 404);
}

function withSecurityHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  if (!headers.has("content-security-policy")) {
    headers.set("content-security-policy", "default-src 'none'; base-uri 'none'; frame-ancestors 'none'");
  }
  headers.set("cache-control", "private, no-store");
  headers.set("x-content-type-options", "nosniff");
  headers.set("referrer-policy", "no-referrer");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * Best-effort unauthenticated rate limit: 60 requests/minute per IP.
 * Limitation: counters live in this Worker instance's memory, so the
 * effective limit is per-instance (Cloudflare may run several), resets
 * on cold start, and is not a substitute for edge rate-limiting rules.
 * It only blunts naive credential guessing against a single instance.
 */
const unauthHits = new Map<string, { count: number; windowStart: number }>();
function unauthRateLimited(request: Request): boolean {
  const ip =
    request.headers.get("cf-connecting-ip") ??
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ??
    "local";
  const now = Date.now();
  const entry = unauthHits.get(ip);
  if (!entry || now - entry.windowStart >= 60_000) {
    if (unauthHits.size >= 4096) {
      for (const [key, hit] of unauthHits) {
        if (now - hit.windowStart >= 60_000) unauthHits.delete(key);
      }
      if (unauthHits.size >= 4096) return true;
    }
    unauthHits.set(ip, { count: 1, windowStart: now });
    return false;
  }
  entry.count += 1;
  return entry.count > 60;
}

async function fetchInner(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);

  if (
    url.pathname === "/" &&
    (request.method === "GET" || request.method === "HEAD")
  ) {
    return chatPageResponse(request);
  }

  if (url.pathname === "/health") {
    return json({ ok: true, service: "duet-room", version: VERSION });
  }

  // Telegram approval-button callbacks. No participant token here:
  // authenticity is the X-Telegram-Bot-Api-Secret-Token header,
  // verified inside handleTelegramWebhook.
  if (url.pathname === "/telegram/webhook" && request.method === "POST") {
    try {
      return await handleTelegramWebhook(env, request);
    } catch (err) {
      console.error("office.webhook_failed");
      return json({ error: "Internal error" }, 500);
    }
  }

  // Activity metadata for watcher scripts, gated by the PULSE_KEY
  // secret: who spoke / when / who was mentioned is a life-pattern
  // leak, so without the key (or with PULSE_KEY unset) this route
  // pretends not to exist. Never returns message text.
  const pulseMatch =
    request.method === "GET" &&
    url.pathname.match(/^\/api\/rooms\/([^/]+)\/pulse$/);
  if (pulseMatch) {
    const presented =
      request.headers.get("x-pulse-key") ?? url.searchParams.get("k");
    if (!env.PULSE_KEY || !presented || !secretEquals(presented, env.PULSE_KEY)) {
      return json({ error: "not found" }, 404);
    }
    try {
      return json(
        await roomPulse(env, decodeURIComponent(pulseMatch[1])),
      );
    } catch (err) {
      if (err instanceof RoomError) {
        return json({ error: err.message, ...(err.code ? { code: err.code } : {}) }, err.status);
      }
      console.error("office.request_failed");
      return json({ error: "Internal error" }, 500);
    }
  }

  const isMcp = url.pathname === "/mcp";
  const isApi = url.pathname.startsWith("/api/");
  if (!isMcp && !isApi) {
    return json(
      {
        service: "duet-room",
        endpoints: ["/", "/health", "/mcp", "/api/rooms"],
        docs: "See README.md in the duet-room repository.",
      },
      404,
    );
  }

  const participant = isApi && !request.headers.has("authorization")
    ? await browserAuth(env, request, url.pathname)
    : await authenticate(env, request);
  if (participant instanceof Response) return participant;
  if (!participant) {
    if (unauthRateLimited(request)) {
      return json({ error: "Too many unauthenticated requests." }, 429);
    }
    return unauthorized();
  }

  try {
    if (url.pathname === SESSION_PATH && request.method === "POST") {
      return await createBrowserSession(env, request, participant);
    }
    return isMcp
      ? await handleMcp(env, participant, request, ctx)
      : await handleApi(env, participant, request, url, ctx);
  } catch (err) {
    if (err instanceof RoomError) {
      return json({ error: err.message, ...(err.code ? { code: err.code } : {}) }, err.status);
    }
    console.error("office.request_failed");
    return json({ error: "Internal error" }, 500);
  }
}

export default {
  /**
   * Hourly cron (wrangler.jsonc triggers): sweep expired unattached
   * uploads. Uploads also clean up opportunistically, so this is a
   * backstop for quiet rooms, not the only path.
   */
  async scheduled(
    _event: ScheduledController,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<void> {
    ctx.waitUntil(cleanupUnattachedFiles(env).catch(() => {}));
    // Dispatcher backstop: reclaim expired leases and offer pending
    // deliveries to the transport. Flag-gated inside the claim, so
    // this is a no-op while dispatcher_enabled is 0. Dead-letter
    // alerts recorded by the pass are sent right after it.
    ctx.waitUntil((async () => {
      await dispatchOnce(env);
      await sendDeadLetterAlerts(env);
    })().catch(() => {}));
    // Lease recovery backstop (#18): expired task leases reach an
    // explicit terminal or recovery state even in quiet rooms.
    ctx.waitUntil(recoverExpiredLeases(env, { recover: true }).catch(() => {}));
  },

  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      // OAuth (ChatGPT) wraps /mcp only when OAUTH_KV is bound.
      // Without the binding the Worker is Bearer-only, exactly as
      // before; REST and existing Bearer MCP are unchanged either way
      // (dual auth via resolveExternalToken in src/oauth.ts).
      if (env.OAUTH_KV) {
        const provider = createOAuthProvider({
          apiFetch: async (req, e, c) => {
            const props = (c as ExecutionContext<OAuthProps>).props;
            const auth = (c as unknown as { auth?: OAuthAuthFacts }).auth;
            const participant = await participantFromProps(e, props, auth);
            if (!participant) {
              return json({ error: "OAuth participant not available" }, 403);
            }
            const scopeError = await enforceOAuthScope(props, auth, req);
            if (scopeError) return scopeError;
            try {
              return await handleMcp(e, participant, req, c);
            } catch (err) {
              if (err instanceof RoomError) {
                return json({ error: err.message, ...(err.code ? { code: err.code } : {}) }, err.status);
              }
              console.error("office.request_failed");
              return json({ error: "Internal error" }, 500);
            }
          },
          defaultFetch: async (req, e, c) => {
            if (new URL(req.url).pathname === "/authorize") {
              return handleAuthorize(e, req);
            }
            return fetchInner(req, e, c);
          },
        }, env);
        return withSecurityHeaders(await provider.fetch(request, env, ctx));
      }
      return withSecurityHeaders(await fetchInner(request, env, ctx));
    } catch {
      console.error("office.unavailable");
      return withSecurityHeaders(json({ error: "Service unavailable" }, 503));
    }
  },

} satisfies ExportedHandler<Env>;
