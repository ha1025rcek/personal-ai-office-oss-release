/** Opt-in web sessions. Keep this separate from bearer, OAuth and scoped task auth. */
import { extractToken, hashToken, participantById } from "./auth.js";
import type { Env, Participant } from "./types.js";

export const SESSION_PATH = "/api/browser-session";
const COOKIE = "__Host-office-session";
const TTL = 7 * 24 * 60 * 60;

function reply(status: number, data: object, cookie?: string) {
  const headers = new Headers({ "cache-control": "no-store" });
  if (cookie !== undefined) {
    headers.set("set-cookie",
      `${COOKIE}=${cookie}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${cookie ? TTL : 0}`);
  }
  return Response.json(data, { status, headers });
}

function sameOrigin(request: Request) {
  const url = new URL(request.url);
  const origin = request.headers.get("origin");
  const site = request.headers.get("sec-fetch-site");
  // Browsers generally omit Origin on same-origin GET. A non-simple custom
  // header is mandatory even on reads, including session discovery.
  return (url.protocol === "https:" || ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
    && (site === null || site === "same-origin")
    && (origin === url.origin || (request.method === "GET" && origin === null));
}

function cookieValue(request: Request) {
  const values = (request.headers.get("cookie") ?? "").split(";")
    .map(part => part.trim()).filter(part => part.startsWith(COOKIE + "="));
  if (values.length !== 1) return null;
  const value = values[0].slice(COOKIE.length + 1);
  return /^[0-9a-f]{64}$/.test(value) ? value : null;
}

// This independent proof is only exposed to scripts via same-origin discovery.
// It also prevents an old tab from acting as another user after cookie rotation.
const proof = (value: string) => hashToken("browser-csrf:" + value);

export async function createBrowserSession(env: Env, request: Request, actor: Participant) {
  const bearer = extractToken(request);
  if (actor.kind !== "human" || !bearer || !sameOrigin(request)
      || request.headers.get("x-office-browser") !== "1") {
    return reply(403, { error: "Human browser login required." });
  }
  const value = Array.from(crypto.getRandomValues(new Uint8Array(32)), b =>
    b.toString(16).padStart(2, "0")).join("");
  const previous = cookieValue(request);
  const [, result] = await env.DB.batch([
    env.DB.prepare("DELETE FROM browser_sessions WHERE expires_at <= datetime('now') OR session_hash = ?")
      .bind(previous ? await hashToken(previous) : null),
    env.DB.prepare(`INSERT INTO browser_sessions (session_hash,participant_id,parent_hash,expires_at)
      SELECT ?, id, token_hash, datetime('now', ?) FROM participants
      WHERE id = ? AND deleted_at IS NULL AND kind = 'human' AND token_hash = ?`)
      .bind(await hashToken(value), "+" + TTL + " seconds", actor.id, await hashToken(bearer)),
  ]);
  return result.meta.changes ? reply(201, { ok: true }, value)
    : reply(401, { error: "Login expired." });
}

// Only the REST routes used by the browser are in scope. Never accept cookies
// at /mcp, /authorize, task-session, OAuth management or deployment endpoints.
function allowed(path: string, method: string) {
  if (path === SESSION_PATH) return method === "GET" || method === "DELETE";
  if (/^\/api\/(rooms|participants|admin\/(agents|workflows|standing))(\/|$)/.test(path)) return true;
  if (method === "GET") {
    return /^\/api\/(me|files\/[^/]+|tasks|approvals|admin\/(flags|mappings))$/.test(path);
  }
  return method === "POST" && /^\/api\/(approvals\/[^/]+\/decision|tasks|admin\/(mappings|stop))$/.test(path);
}

export async function browserAuth(
  env: Env, request: Request, path: string,
): Promise<Response | Participant | null> {
  if (!allowed(path, request.method) || request.headers.has("authorization")) return null;
  const discover = path === SESSION_PATH && request.method === "GET";
  const value = cookieValue(request);
  if (!value && !discover) return null;
  if (!sameOrigin(request) || (discover
    ? request.headers.get("x-office-browser") !== "1"
    : request.headers.get("x-office-csrf") !== await proof(value!))) {
    return reply(403, { error: "Same-origin browser proof required." });
  }
  if (!value) return reply(200, { active: false });
  const hash = await hashToken(value);
  if (path === SESSION_PATH && request.method === "DELETE") {
    await env.DB.prepare("DELETE FROM browser_sessions WHERE session_hash = ?").bind(hash).run();
    return reply(200, { ok: true }, "");
  }
  const row = await env.DB.prepare(`SELECT p.id FROM browser_sessions s
    JOIN participants p ON p.id = s.participant_id AND p.token_hash = s.parent_hash
    WHERE s.session_hash = ? AND s.expires_at > datetime('now')
      AND p.kind = 'human' AND p.deleted_at IS NULL`).bind(hash).first<{ id: string }>();
  // Use the common membership check, including guest room expiry/revocation.
  const actor = row && await participantById(env, row.id);
  if (!actor || actor.kind !== "human") return discover ? reply(200, { active: false }) : null;
  return discover ? reply(200, { active: true, csrf: await proof(value) }) : actor;
}
