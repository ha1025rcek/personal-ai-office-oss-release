/**
 * Authentication for duet-room v0.1: per-participant bearer tokens.
 *
 * Each participant (the human, Claude Duet, Muse, ...) gets their own
 * random token. The token *is* the identity: whoever presents it posts as
 * that participant, so agents cannot impersonate each other. Only the
 * SHA-256 hash is stored in D1.
 *
 * Only Authorization: Bearer is accepted. Never put credentials in URLs.
 * Upgrade path: wrap the /mcp route with an OAuth 2.1 provider
 * (@cloudflare/workers-oauth-provider), which is what claude.ai custom
 * connectors prefer, and map the OAuth subject to a participant row.
 * The room logic does not change; only `authenticate()` does.
 */

import { mentionNameFor, parseAliases } from "./mentions.js";
import { needsNaming } from "./names.js";
import type { Env, Participant } from "./types.js";

/** Hex-encoded SHA-256 of a token, as stored in participants.token_hash. */
export async function hashToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(token),
  );
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** Extract the bearer token from a request, header only. */
export function extractToken(request: Request): string | null {
  const header = request.headers.get("authorization");
  if (header?.toLowerCase().startsWith("bearer ")) {
    return header.slice("bearer ".length).trim();
  }
  // Personal AI Office: token-in-URL disabled; header only.
  return null;
}

/**
 * Resolve a request to a participant, or null if the token is missing or
 * unknown. Callers turn null into a 401.
 */
export async function authenticate(
  env: Env,
  request: Request,
): Promise<Participant | null> {
  const token = extractToken(request);
  if (!token) return null;

  const scoped = token.startsWith("office-task.");
  if (scoped) {
    const path = new URL(request.url).pathname;
    const allowed = request.method === "GET"
      ? /^\/api\/tasks(?:\/[A-Za-z0-9._-]+)?$/.test(path)
      : request.method === "POST" && /^\/api\/tasks\/[A-Za-z0-9._-]+\/(claim|renew|complete)$/.test(path);
    if (!allowed) return null;
  }
  const identity = scoped
    ? `kind = 'agent' AND EXISTS (SELECT 1 FROM task_sessions
         WHERE session_hash = ? AND participant_id = participants.id
           AND parent_hash = participants.token_hash AND expires_at > datetime('now'))`
    : "token_hash = ?";
  const row = await env.DB.prepare(
    `SELECT id, display_name, kind, is_admin, aliases, suggested_name FROM participants
      WHERE ${identity} AND deleted_at IS NULL`,
  )
    .bind(await hashToken(token))
    .first<{
      id: string;
      display_name: string;
      kind: "human" | "agent";
      is_admin: number;
      aliases: string;
      suggested_name: string | null;
    }>();

  if (!row) return null;
  return toParticipant(row);
}

type ParticipantRow = {
  id: string;
  display_name: string;
  kind: "human" | "agent";
  is_admin: number;
  aliases: string;
  suggested_name: string | null;
};

function toParticipant(row: ParticipantRow): Participant {
  const aliases = parseAliases(row.aliases);
  return {
    id: row.id,
    displayName: row.display_name,
    kind: row.kind,
    isAdmin: row.kind === "human" && row.is_admin === 1,
    aliases,
    mentionName: mentionNameFor({
      id: row.id,
      displayName: row.display_name,
      aliases,
    }),
    needsNaming: needsNaming({
      id: row.id,
      displayName: row.display_name,
      kind: row.kind,
      aliases,
    }),
    suggestedName: row.suggested_name,
  };
}

// One short-lived, revocable REST-only credential per agent. It inherits
// live membership checks and cannot become a general Office bearer token.
export async function issueTaskSession(env: Env, actor: Participant, request: Request) {
  const token = "office-task." + crypto.randomUUID() + crypto.randomUUID();
  const result = await env.DB.prepare(
    `INSERT INTO task_sessions (participant_id, session_hash, parent_hash, expires_at, mapping_id)
     SELECT id, ?, token_hash, datetime('now','+15 minutes'), m.mapping_id FROM participants JOIN agent_mappings m ON m.participant_id = participants.id
       WHERE id = ? AND token_hash = ? AND kind = 'agent' AND deleted_at IS NULL
       AND EXISTS (SELECT 1 FROM system_flags WHERE key='agent_writes_enabled' AND value='1')
     ON CONFLICT(participant_id) DO UPDATE SET session_hash=excluded.session_hash,
       parent_hash=excluded.parent_hash, expires_at=excluded.expires_at, mapping_id=excluded.mapping_id`,
  ).bind(await hashToken(token), actor.id, await hashToken(extractToken(request)!)).run();
  return result.meta.changes ? { token, expires_in: 900 } : null;
}

/** Load a participant by id (OAuth props mapping). Null if absent/deleted. */
export async function participantById(
  env: Env,
  id: string,
): Promise<Participant | null> {
  const row = await env.DB.prepare(
    `SELECT id, display_name, kind, is_admin, aliases, suggested_name
       FROM participants WHERE id = ? AND deleted_at IS NULL`,
  ).bind(id).first<ParticipantRow>();
  return row ? toParticipant(row) : null;
}
