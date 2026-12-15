/**
 * Multi-agent OAuth connection (Personal AI Office).
 *
 * Providers whose custom MCP only supports OAuth / no-auth (ChatGPT,
 * other providers, ...) connect through Cloudflare's official
 * @cloudflare/workers-oauth-provider wrapping /mcp. Existing Bearer
 * participant tokens keep working on the same /mcp path via
 * resolveExternalToken.
 *
 * Identity model (no hardcoded agent):
 *  - Identity is the participant row. Provider label is admin-entered
 *    display metadata only; verified client identity is the OAuth
 *    clientId from registration/token, stored separately.
 *  - Multiple accounts/instances of one provider are separate
 *    participants (assistant-01, assistant-02, agent-b-01, agent-c-01, ...);
 *    adding one needs only an admin invite + consent, no code change.
 *  - OS Agent ID lives in agent_mappings, separate from OAuth. An
 *    OAuth grant never creates a mapping or inherits OS/memory scope.
 *  - Consent is two-step: (1) admin authentication, (2) participant
 *    selection. Participant/OS Agent ID lists are never rendered
 *    before admin auth. Admin auth attempts are rate limited.
 *  - Scopes mcp:read / mcp:write are granted at consent (subset of
 *    requested; legacy "mcp" = read+write) and enforced server-side
 *    per MCP tool. Bearer participants are unaffected.
 *
 * Audience: canonical resource comes from env.OAUTH_RESOURCE
 * (production default below; local/CI sets http://localhost/mcp).
 * Audience validation is always enforced by the provider against
 * that environment's resource; environments never share tokens.
 *
 * Revocation is DB-authoritative: every grant writes an
 * oauth_bindings row and every OAuth MCP request requires an active
 * binding matching participant + client + subject + binding id, with
 * the participant token-hash snapshot still equal to the current row.
 * Revoking in DB blocks access even if the OAuth token is still valid
 * in KV, KV is restored, or the participant id is re-registered.
 * D1 restore to a pre-revocation point is the one case code cannot
 * detect alone: see restore procedure in docs/OAUTH-MULTI-AGENT.md
 * (mandatory re-revoke + binding audit before reopening).
 *
 * Consent uses the provider consent transaction (beginConsent /
 * approveConsent): handle is browser-bound by cookie and one-time,
 * giving CSRF protection and preventing auth-request reuse.
 *
 * Admin auth: validateAdminSession() is the future login-session
 * hook (stub returns null); otherwise admin participant token,
 * verified in memory only, then a short-lived HMAC-signed cookie
 * carries step-1 auth to step 2 (no token stored).
 *
 * OAUTH_KV absent = OAuth disabled, Bearer-only (safety switch).
 */

import { OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { authenticate, participantById } from "./auth.js";
import type { Env, Participant } from "./types.js";

export const DEFAULT_OAUTH_RESOURCE =
  "https://your-office.example.workers.dev/mcp";
export const SCOPE_READ = "mcp:read";
export const SCOPE_WRITE = "mcp:write";
export const ACCESS_TOKEN_TTL_SECONDS = 3600;
export const REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 3600;

export function oauthResource(env: Env): string {
  return env.OAUTH_RESOURCE || DEFAULT_OAUTH_RESOURCE;
}

const WRITE_TOOLS = new Set([
  "send_message", "react", "claim_task", "renew_task",
  "complete_task", "request_approval",
]);

const PARTICIPANT_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const PROVIDER_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const CONSENT_AUTH_COOKIE = "office_consent_admin";
const CONSENT_AUTH_TTL_MS = 5 * 60 * 1000;

export interface OAuthProps {
  participantId: string;
  provider?: string;
  bindingId?: string;
  scopes?: string[];
  authSource: "oauth" | "bearer";
}

export interface OAuthAuthFacts {
  userId?: string;
  clientId?: string;
  scope?: string[];
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function page(
  html: string,
  extraHeaders?: Headers,
  formActionOrigin?: string | null,
): Response {
  const headers = new Headers(extraHeaders);
  headers.set("content-type", "text/html; charset=utf-8");
  headers.set("cache-control", "no-store");
  // The grant form POST answers 302 to the client's registered
  // redirect_uri. Browsers enforce form-action across the redirect
  // chain, so 'self' alone silently blocks delivery of the
  // authorization code to any external client (third-party clients).
  // Allow exactly the validated redirect origin, nothing broader.
  const formAction = formActionOrigin
    ? `form-action 'self' ${formActionOrigin}`
    : "form-action 'self'";
  headers.set(
    "content-security-policy",
    `default-src 'none'; ${formAction}; base-uri 'none'; frame-ancestors 'none'`,
  );
  return new Response(html, { status: 200, headers });
}

/** Origin of a provider-validated redirect_uri, for CSP form-action.
 *  Only https (or loopback http, for local apps) is ever emitted. */
function redirectOrigin(redirectUri: string): string | null {
  try {
    const url = new URL(redirectUri);
    const loopback = url.hostname === "localhost" ||
      url.hostname === "127.0.0.1" || url.hostname === "[::1]";
    if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
      return null;
    }
    return url.origin;
  } catch {
    return null;
  }
}

interface EligibleAgent {
  id: string;
  displayName: string;
  agentId: string | null;
}

async function eligibleAgents(env: Env): Promise<EligibleAgent[]> {
  return (
    await env.DB.prepare(
      `SELECT p.id, p.display_name AS displayName, m.agent_id AS agentId
         FROM participants p
         LEFT JOIN agent_mappings m ON m.participant_id = p.id
        WHERE p.kind = 'agent' AND p.is_admin = 0 AND p.deleted_at IS NULL
        ORDER BY p.id`,
    ).all<EligibleAgent>()
  ).results;
}

/** Step 1: admin authentication only. No participant data rendered. */
function adminAuthPage(opts: {
  handle: string;
  clientName: string;
  clientId: string;
  redirectHost: string;
  redirectUri: string;
  redirectIsLoopback: boolean;
  requestedScope: string[];
  extraHeaders?: Headers;
}): Response {
  return page(`<!doctype html>
<html lang="ko"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Personal AI Office — 관리자 인증</title></head>
<body>
<h1>에이전트 연결 승인 — 관리자 인증</h1>
<dl>
<dt>검증된 OAuth 클라이언트</dt><dd>${escapeHtml(opts.clientName)} (<code>${escapeHtml(opts.clientId)}</code>)</dd>
<dt>리다이렉트 대상</dt><dd>${escapeHtml(opts.redirectHost)}${opts.redirectIsLoopback ? " (로컬 앱 주의)" : ""}</dd>
<dt>요청 권한 범위</dt><dd>${escapeHtml(opts.requestedScope.join(" ") || SCOPE_READ)}</dd>
<dt>유효기간</dt><dd>액세스 토큰 ${ACCESS_TOKEN_TTL_SECONDS / 3600}시간, 갱신 토큰 ${REFRESH_TOKEN_TTL_SECONDS / 86400}일 (DB 바인딩 폐기 시 즉시 차단)</dd>
</dl>
<p>연결 대상 선택은 관리자 인증 후에만 표시됩니다. 관리자 토큰은
검증에만 쓰이고 저장·기록되지 않습니다.</p>
<form method="POST" action="/authorize">
<input type="hidden" name="step" value="auth">
<input type="hidden" name="consent_handle" value="${escapeHtml(opts.handle)}">
<input type="hidden" name="client_id" value="${escapeHtml(opts.clientId)}">
<input type="hidden" name="client_name" value="${escapeHtml(opts.clientName)}">
<input type="hidden" name="requested_scope" value="${escapeHtml(opts.requestedScope.join(" "))}">
<input type="hidden" name="redirect_uri" value="${escapeHtml(opts.redirectUri)}">
<label>관리자 토큰 <input type="password" name="admin_token" autocomplete="off" required></label>
<button type="submit">관리자 인증</button>
</form>
</body></html>`, opts.extraHeaders);
}

/** Step 2: participant + scope selection, admin already verified. */
function selectionPage(opts: {
  handle: string;
  clientName: string;
  clientId: string;
  requestedScope: string[];
  formActionOrigin: string | null;
  agents: EligibleAgent[];
  extraHeaders?: Headers;
}): Response {
  const options = opts.agents
    .map(
      (a) =>
        `<option value="${escapeHtml(a.id)}">${escapeHtml(a.id)} (${escapeHtml(a.displayName)}${a.agentId ? ` · OS ${escapeHtml(a.agentId)}` : " · OS 매핑 없음"})</option>`,
    )
    .join("\n");
  const wantsWrite = opts.requestedScope.includes(SCOPE_WRITE) ||
    opts.requestedScope.includes("mcp");
  return page(`<!doctype html>
<html lang="ko"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Personal AI Office — 연결 대상 선택</title></head>
<body>
<h1>연결 대상 선택</h1>
<dl>
<dt>검증된 OAuth 클라이언트</dt><dd>${escapeHtml(opts.clientName)} (<code>${escapeHtml(opts.clientId)}</code>)</dd>
<dt>요청 권한 범위</dt><dd>${escapeHtml(opts.requestedScope.join(" ") || SCOPE_READ)}</dd>
<dt>유효기간</dt><dd>액세스 토큰 ${ACCESS_TOKEN_TTL_SECONDS / 3600}시간, 갱신 토큰 ${REFRESH_TOKEN_TTL_SECONDS / 86400}일</dd>
</dl>
<p>공급자 표시명은 관리자가 입력하는 메타데이터이며, 검증된 신원은
위 OAuth 클라이언트와 선택한 참가자입니다.</p>
<form method="POST" action="/authorize">
<input type="hidden" name="step" value="grant">
<input type="hidden" name="consent_handle" value="${escapeHtml(opts.handle)}">
<label>에이전트 참가자
<select name="participant_id" required>${options}</select></label>
<label>공급자 표시명 (예: provider-a, provider-b)
<input name="provider" pattern="[a-z0-9][a-z0-9-]{0,31}" required></label>
<label><input type="checkbox" name="scope_read" checked disabled> 읽기 (${SCOPE_READ})</label>
<label><input type="checkbox" name="scope_write"> 쓰기 (${SCOPE_WRITE})</label>
<button type="submit">승인</button>
</form>
</body></html>`, opts.extraHeaders, opts.formActionOrigin);
}

/**
 * Future login-session hook (issue #5). Design: server-issued
 * cookie `office_admin_session`, HttpOnly, Secure, SameSite=Lax,
 * Path=/, Max-Age 12h, value = opaque session id; server stores
 * only its SHA-256 hash with participant id + expiry + revoked_at,
 * validated here and returning the human admin participant.
 * Consent then skips token entry. Stub: always null (no weakening).
 */
export async function validateAdminSession(
  _env: Env,
  _request: Request,
): Promise<Participant | null> {
  return null;
}

/** In-memory admin-auth rate limit (per instance; documented limit).
 *  5 failures / 10 min per IP, 20 / 10 min global. */
const authFailures = new Map<string, number[]>();
function rateLimited(key: string, now: number): boolean {
  const limit = key === "__global__" ? 20 : 5;
  const hits = (authFailures.get(key) ?? []).filter((t) => now - t < 600_000);
  authFailures.set(key, hits);
  return hits.length >= limit;
}
function recordAuthFailure(key: string, now: number): void {
  const hits = authFailures.get(key) ?? [];
  hits.push(now);
  authFailures.set(key, hits);
}
function clientIp(request: Request): string {
  return request.headers.get("cf-connecting-ip") ??
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ??
    "unknown";
}

async function hmacHex(key: string, data: string): Promise<string> {
  const cryptoKey = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(key),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(data));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

interface ConsentAuth {
  handle: string;
  adminId: string;
  clientId: string;
  clientName: string;
  requestedScope: string[];
  redirectOrigin: string | null;
  exp: number;
}

async function signConsentAuth(env: Env, payload: ConsentAuth): Promise<string | null> {
  const row = await env.DB.prepare(
    "SELECT token_hash FROM participants WHERE id = ? AND deleted_at IS NULL",
  ).bind(payload.adminId).first<{ token_hash: string }>();
  if (!row) return null;
  const body = btoa(JSON.stringify(payload)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  return `${body}.${await hmacHex(row.token_hash, body)}`;
}

async function verifyConsentAuth(
  env: Env,
  request: Request,
  handle: string,
): Promise<ConsentAuth | null> {
  const cookie = request.headers.get("cookie") ?? "";
  const value = cookie.split(";").map((c) => c.trim())
    .find((c) => c.startsWith(CONSENT_AUTH_COOKIE + "="))
    ?.slice(CONSENT_AUTH_COOKIE.length + 1);
  if (!value) return null;
  const [body, sig] = value.split(".");
  if (!body || !sig) return null;
  let payload: ConsentAuth;
  try {
    payload = JSON.parse(atob(body.replaceAll("-", "+").replaceAll("_", "/")));
  } catch { return null; }
  if (payload.handle !== handle || payload.exp < Date.now()) return null;
  const row = await env.DB.prepare(
    `SELECT token_hash FROM participants
      WHERE id = ? AND kind = 'human' AND is_admin = 1 AND deleted_at IS NULL`,
  ).bind(payload.adminId).first<{ token_hash: string }>();
  if (!row) return null;
  const expected = await hmacHex(row.token_hash, body);
  return expected === sig ? payload : null;
}

async function verifyAdmin(
  env: Env,
  request: Request,
  adminToken: string,
): Promise<Participant | null> {
  const session = await validateAdminSession(env, request);
  if (session?.kind === "human" && session.isAdmin) return session;
  if (!adminToken) return null;
  const probe = new Request(new URL(request.url).origin + "/api/me", {
    headers: { authorization: `Bearer ${adminToken}` },
  });
  const admin = await authenticate(env, probe);
  return admin?.kind === "human" && admin.isAdmin ? admin : null;
}

export async function handleAuthorize(
  env: Env,
  request: Request,
): Promise<Response> {
  const helpers = env.OAUTH_PROVIDER;
  if (!helpers) return new Response("OAuth not configured", { status: 404 });

  if (request.method === "GET") {
    let authRequest;
    try {
      authRequest = await helpers.parseAuthRequest(request);
    } catch {
      return new Response("잘못된 인가 요청입니다.", { status: 400 });
    }
    const [desc, txn] = await Promise.all([
      helpers.describeConsent(authRequest),
      helpers.beginConsent(authRequest),
    ]);
    // No participant/OS Agent ID data before admin authentication.
    return adminAuthPage({
      handle: txn.handle,
      clientName: desc.clientName,
      clientId: desc.clientId,
      redirectHost: desc.redirectHost,
      redirectUri: desc.redirectUri,
      redirectIsLoopback: desc.redirectIsLoopback,
      requestedScope: desc.scope,
      extraHeaders: txn.headers,
    });
  }
  if (request.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }

  const form = await request.formData();
  const step = String(form.get("step") ?? "");
  const handle = String(form.get("consent_handle") ?? "");
  const now = Date.now();
  const ip = clientIp(request);

  if (step === "auth") {
    if (rateLimited(ip, now) || rateLimited("__global__", now)) {
      return new Response("관리자 인증 시도가 너무 많습니다. 잠시 후 다시 시도하세요.", { status: 429 });
    }
    const admin = await verifyAdmin(env, request, String(form.get("admin_token") ?? ""));
    if (!admin) {
      recordAuthFailure(ip, now);
      recordAuthFailure("__global__", now);
      return new Response("관리자 인증에 실패했습니다.", { status: 403 });
    }
    // Re-derive client facts from the consent transaction via a
    // fresh parse is not possible from handle alone; client identity
    // for display comes from hidden fields signed into the cookie
    // only after admin auth, and final grant re-verifies against
    // approveConsent's authRequest clientId.
    const payload: ConsentAuth = {
      handle,
      adminId: admin.id,
      clientId: String(form.get("client_id") ?? ""),
      clientName: String(form.get("client_name") ?? ""),
      requestedScope: String(form.get("requested_scope") ?? "").split(" ").filter(Boolean),
      // Only widens this page's CSP form-action to the redirect
      // origin; the redirect target itself comes from the provider
      // consent transaction, never from this field.
      redirectOrigin: redirectOrigin(String(form.get("redirect_uri") ?? "")),
      exp: now + CONSENT_AUTH_TTL_MS,
    };
    const signed = await signConsentAuth(env, payload);
    if (!signed) return new Response("관리자 인증에 실패했습니다.", { status: 403 });
    const headers = new Headers();
    headers.append("set-cookie",
      `${CONSENT_AUTH_COOKIE}=${signed}; HttpOnly; Secure; SameSite=Lax; Path=/authorize; Max-Age=300`);
    return selectionPage({
      handle,
      clientName: payload.clientName,
      clientId: payload.clientId,
      requestedScope: payload.requestedScope,
      formActionOrigin: payload.redirectOrigin,
      agents: await eligibleAgents(env),
      extraHeaders: headers,
    });
  }

  if (step !== "grant") return new Response("잘못된 요청입니다.", { status: 400 });
  const consentAuth = await verifyConsentAuth(env, request, handle);
  if (!consentAuth) {
    return new Response("관리자 인증이 필요합니다.", { status: 403 });
  }
  const participantId = String(form.get("participant_id") ?? "");
  const provider = String(form.get("provider") ?? "").toLowerCase();
  if (!PARTICIPANT_ID_RE.test(participantId) || !PROVIDER_RE.test(provider)) {
    return new Response("참가자 또는 공급자 형식이 올바르지 않습니다.", { status: 400 });
  }
  const targetRow = await env.DB.prepare(
    `SELECT id, kind, is_admin, token_hash FROM participants
      WHERE id = ? AND deleted_at IS NULL`,
  )
    .bind(participantId)
    .first<{ id: string; kind: string; is_admin: number; token_hash: string }>();
  if (!targetRow || targetRow.kind !== "agent" || targetRow.is_admin !== 0) {
    return new Response(
      "선택한 참가자가 없거나 비관리자 에이전트가 아닙니다. 먼저 관리자가 초대해야 합니다.",
      { status: 403 },
    );
  }

  // Granted scopes: subset of requested (legacy "mcp" = read+write),
  // narrowed by admin selection. Computed BEFORE approveConsent so
  // the provider never grants beyond requested. Requested scope was
  // captured at step 1 from describeConsent and signed into the
  // consent-auth cookie; final authRequest scope is re-checked.
  const requested = new Set(consentAuth.requestedScope);
  const grantedScope: string[] = [SCOPE_READ];
  const writeRequested = requested.has(SCOPE_WRITE) || requested.has("mcp");
  if (writeRequested && form.get("scope_write") !== null) grantedScope.push(SCOPE_WRITE);
  if (requested.has("offline_access")) grantedScope.push("offline_access");
  let approved;
  try {
    approved = await helpers.approveConsent(request, handle, {
      scope: grantedScope,
    });
  } catch {
    return new Response("동의 요청이 유효하지 않거나 이미 사용됐습니다.", { status: 400 });
  }
  const authRequest = approved.request;
  const finalRequested = new Set(authRequest.scope);
  const escalated = grantedScope.some((sc) =>
    sc === SCOPE_WRITE
      ? !(finalRequested.has(SCOPE_WRITE) || finalRequested.has("mcp"))
      : sc !== SCOPE_READ && !finalRequested.has(sc));
  if (escalated) {
    return new Response("요청 범위를 초과한 권한은 부여할 수 없습니다.", { status: 400 });
  }

  // Verified client identity from registration, distinct from the
  // admin-entered provider label.
  let verifiedClientName: string | null = null;
  try {
    const client = await helpers.lookupClient(authRequest.clientId);
    verifiedClientName = client?.clientName ?? null;
  } catch { verifiedClientName = null; }
  const bindingId = crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE oauth_bindings SET revoked_at = datetime('now'), revoked_by = ?
        WHERE participant_id = ? AND client_id = ? AND revoked_at IS NULL`,
    ).bind(consentAuth.adminId, participantId, authRequest.clientId),
    env.DB.prepare(
      `INSERT INTO oauth_bindings
         (id, participant_id, client_id, subject, provider, client_name,
          scopes, participant_token_hash, granted_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(bindingId, participantId, authRequest.clientId, participantId,
      provider, verifiedClientName, grantedScope.join(" "),
      targetRow.token_hash, consentAuth.adminId),
  ]);

  const { redirectTo } = await helpers.completeAuthorization({
    request: authRequest,
    userId: participantId,
    metadata: { approvedBy: consentAuth.adminId, provider, bindingId },
    scope: grantedScope,
    props: {
      participantId, provider, bindingId, scopes: grantedScope,
      authSource: "oauth",
    } satisfies OAuthProps,
  });
  const headers = new Headers(approved.headers);
  headers.set("location", redirectTo);
  headers.append("set-cookie",
    `${CONSENT_AUTH_COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/authorize; Max-Age=0`);
  return new Response(null, { status: 302, headers });
}

export async function listOAuthBindings(env: Env) {
  return (
    await env.DB.prepare(
      `SELECT id, participant_id AS participantId, client_id AS clientId,
              subject, provider AS providerLabel, client_name AS clientName,
              scopes, granted_by AS grantedBy,
              granted_at AS grantedAt, revoked_at AS revokedAt,
              revoked_by AS revokedBy
         FROM oauth_bindings ORDER BY granted_at DESC`,
    ).all()
  ).results;
}

export async function revokeOAuthBindings(
  env: Env,
  admin: Participant,
  payload: Record<string, unknown>,
): Promise<number> {
  const bindingId = typeof payload.binding_id === "string" ? payload.binding_id : null;
  const participantId = typeof payload.participant_id === "string" ? payload.participant_id : null;
  const clientId = typeof payload.client_id === "string" ? payload.client_id : null;
  if (bindingId) {
    const r = await env.DB.prepare(
      `UPDATE oauth_bindings SET revoked_at = datetime('now'), revoked_by = ?
        WHERE id = ? AND revoked_at IS NULL`,
    ).bind(admin.id, bindingId).run();
    return r.meta.changes;
  }
  if (participantId) {
    const r = await env.DB.prepare(
      `UPDATE oauth_bindings SET revoked_at = datetime('now'), revoked_by = ?
        WHERE participant_id = ? AND revoked_at IS NULL
          AND (? IS NULL OR client_id = ?)`,
    ).bind(admin.id, participantId, clientId, clientId).run();
    return r.meta.changes;
  }
  return 0;
}

export async function participantFromProps(
  env: Env,
  props: OAuthProps | undefined,
  auth?: OAuthAuthFacts,
): Promise<Participant | null> {
  if (!props?.participantId) return null;
  const participant = await participantById(env, props.participantId);
  if (!participant) return null;
  if (props.authSource !== "oauth") return participant;
  if (participant.kind !== "agent" || participant.isAdmin) return null;
  if (!props.bindingId || !auth?.clientId || auth.userId !== props.participantId) {
    return null;
  }
  const binding = await env.DB.prepare(
    `SELECT b.id FROM oauth_bindings b
       JOIN participants p ON p.id = b.participant_id
       JOIN participants g ON g.id = b.granted_by
      WHERE b.id = ? AND b.participant_id = ? AND b.client_id = ?
        AND b.subject = ? AND b.revoked_at IS NULL
        AND b.participant_token_hash = p.token_hash
        AND p.deleted_at IS NULL AND p.kind = 'agent' AND p.is_admin = 0
        AND g.deleted_at IS NULL AND g.kind = 'human' AND g.is_admin = 1`,
  )
    .bind(props.bindingId, props.participantId, auth.clientId, auth.userId)
    .first();
  return binding ? participant : null;
}

/** Server-side scope enforcement for OAuth MCP tool calls.
 *  Bearer participants are unaffected. Returns error Response or null. */
export async function enforceOAuthScope(
  props: OAuthProps | undefined,
  auth: OAuthAuthFacts | undefined,
  request: Request,
): Promise<Response | null> {
  if (props?.authSource !== "oauth" || request.method !== "POST") return null;
  let body: { method?: unknown; params?: { name?: unknown } } | null = null;
  try { body = await request.clone().json(); } catch { return null; }
  if (body?.method !== "tools/call") return null;
  const tool = String(body.params?.name ?? "");
  const scopes = new Set(auth?.scope ?? props.scopes ?? []);
  const hasRead = scopes.has(SCOPE_READ) || scopes.has("mcp");
  const hasWrite = scopes.has(SCOPE_WRITE) || scopes.has("mcp");
  if (WRITE_TOOLS.has(tool) && !hasWrite) {
    return new Response(
      JSON.stringify({ error: `insufficient_scope: ${SCOPE_WRITE} required for ${tool}` }),
      { status: 403, headers: { "content-type": "application/json" } },
    );
  }
  if (!WRITE_TOOLS.has(tool) && !hasRead) {
    return new Response(
      JSON.stringify({ error: `insufficient_scope: ${SCOPE_READ} required` }),
      { status: 403, headers: { "content-type": "application/json" } },
    );
  }
  return null;
}

export interface OAuthWiring {
  apiFetch: (request: Request, env: Env, ctx: ExecutionContext) => Promise<Response>;
  defaultFetch: (request: Request, env: Env, ctx: ExecutionContext) => Promise<Response>;
}

export function createOAuthProvider(wiring: OAuthWiring, env: Env) {
  const resource = oauthResource(env);
  return new OAuthProvider<Env>({
    apiRoute: "/mcp",
    apiHandler: { fetch: wiring.apiFetch },
    defaultHandler: { fetch: wiring.defaultFetch },
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/oauth/token",
    clientRegistrationEndpoint: "/oauth/register",
    scopesSupported: [SCOPE_READ, SCOPE_WRITE, "offline_access"],
    accessTokenTTL: ACCESS_TOKEN_TTL_SECONDS,
    refreshTokenTTL: REFRESH_TOKEN_TTL_SECONDS,
    resourceMetadata: {
      resource,
      authorization_servers: [new URL(resource).origin],
      scopes_supported: [SCOPE_READ, SCOPE_WRITE],
      resource_name: "Personal AI Office MCP",
    },
    resolveExternalToken: async ({ token, env: e }) => {
      const probe = new Request("https://office.invalid/mcp", {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
      });
      const participant = await authenticate(e, probe);
      if (!participant) return null;
      return {
        props: { participantId: participant.id, authSource: "bearer" } satisfies OAuthProps,
        audience: resource,
      };
    },
  });
}
