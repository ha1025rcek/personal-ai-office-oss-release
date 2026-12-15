// Local multi-agent OAuth tests. Miniflare only, synthetic tokens
// parsed from seed stderr, never printed. Run: node test/oauth.mjs
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { unstable_splitSqlQuery } from "wrangler";

const requireWrangler = createRequire(import.meta.resolve("wrangler"));
const { build } = requireWrangler("esbuild");
const { Miniflare, convertV4MiniflareOptions } = requireWrangler("miniflare");
const { outputFiles } = await build({
  entryPoints: ["src/index.ts"], bundle: true, write: false, format: "esm",
  target: "es2022", external: ["node:*", "cloudflare:*"], conditions: ["workerd", "worker"],
});
const mf = new Miniflare(convertV4MiniflareOptions({
  script: outputFiles[0].text, modules: true, compatibilityDate: "2026-12-01",
  compatibilityFlags: ["nodejs_compat"], d1Databases: ["DB"],
  kvNamespaces: ["OAUTH_KV"],
  bindings: { OAUTH_RESOURCE: "http://localhost/mcp" },
  outboundService: () => new Response(null, { status: 403 }),
}));
const seed = spawnSync(process.execPath, ["scripts/seed.mjs"], { encoding: "utf8" });
assert.equal(seed.status, 0);
const tokens = Object.fromEntries(
  seed.stderr.trim().split("\n").map((line) => line.split("\t")),
);
const db = await mf.getD1Database("DB");
for (const source of [readFileSync("schema.sql", "utf8"), seed.stdout]) {
  await db.batch(unstable_splitSqlQuery(source).map((sql) => db.prepare(sql)));
}
const hash = (t) => createHash("sha256").update(t).digest("hex");
async function addAgent(id, displayName) {
  await db.prepare(
    `INSERT INTO participants (id, display_name, kind, is_admin, aliases, token_hash)
     VALUES (?, ?, 'agent', 0, '[]', ?)`,
  ).bind(id, displayName, hash(`synthetic-${id}-token`)).run();
  await db.prepare(
    "INSERT OR IGNORE INTO room_members (room_id, participant_id) VALUES ('lobby', ?)",
  ).bind(id).run();
}
for (const [id, name] of [
  ["assistant-01", "ChatGPT 01"], ["assistant-02", "ChatGPT 02"],
  ["agent-b-01", "Agent B 01"], ["agent-c-01", "Agent C 01"], ["agent-b", "AgentB"],
]) await addAgent(id, name);
await db.prepare(
  `INSERT INTO agent_mappings (participant_id, agent_id, mapping_id, approved_by, registry_revision)
   VALUES ('assistant-01', 'agent-assistant-01', 'map-test-1', 'user', 1)`,
).run();

let passed = 0;
const ok = (name, cond) => { assert.ok(cond, name); console.log("ok", name); passed++; };
const fetchLocal = (path, init = {}) =>
  mf.dispatchFetch("http://localhost" + path, init);
const mcpBody = (method, params = {}) => JSON.stringify({
  jsonrpc: "2.0", id: 1, method, params,
});
const initParams = {
  protocolVersion: "2025-03-26", capabilities: {},
  clientInfo: { name: "oauth-test", version: "1.0" },
};
async function mcp(token, method = "initialize", params = initParams) {
  return fetchLocal("/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: mcpBody(method, params),
  });
}
async function registerClient(name, redirectUri, authMethod = "none") {
  const res = await fetchLocal("/oauth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: name,
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: authMethod,
    }),
  });
  assert.ok(res.status === 200 || res.status === 201, `register ${name}`);
  return res.json();
}
function cookieHeader(res) {
  const cookies = res.headers.getSetCookie?.() ?? [];
  return cookies.map((c) => c.split(";")[0]).join("; ");
}
/** Full authorize flow (two-step consent). */
async function authorize(client, redirectUri, opts = {}) {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const params = new URLSearchParams({
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: opts.redirectUri ?? redirectUri,
    scope: opts.scope ?? "mcp:read mcp:write offline_access",
    state: "test-state",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: "http://localhost/mcp",
  });
  const getRes = await fetchLocal(`/authorize?${params}`);
  const html = await getRes.text();
  const handle = html.match(/name="consent_handle" value="([^"]+)"/)?.[1];
  let cookie = cookieHeader(getRes);
  if (opts.stopAfterGet) return { getRes, html, handle, cookie, params, verifier };
  // Step 1: admin authentication.
  const hidden = (name) => html.match(new RegExp(`name="${name}" value="([^"]*)"`))?.[1] ?? "";
  const authRes = await fetchLocal("/authorize", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie },
    body: new URLSearchParams({
      step: "auth", consent_handle: handle ?? "",
      client_id: hidden("client_id"), client_name: hidden("client_name"),
      requested_scope: hidden("requested_scope"),
      redirect_uri: hidden("redirect_uri"),
      admin_token: opts.adminToken ?? tokens.user,
    }),
    redirect: "manual",
  });
  const authHtml = await authRes.text();
  const authCookie = cookieHeader(authRes);
  if (authCookie) cookie = [cookie, authCookie].filter(Boolean).join("; ");
  if (opts.stopAfterAuth) return { getRes, html, handle, cookie, params, verifier, authRes, authHtml };
  if (authRes.status !== 200) {
    return { getRes, html, handle, cookie, params, verifier, authRes, postRes: authRes };
  }
  // Step 2: participant + scope selection.
  const form = new URLSearchParams({
    step: "grant",
    consent_handle: opts.handle ?? handle ?? "",
    participant_id: opts.participant ?? "assistant-01",
    provider: opts.provider ?? "chatgpt",
  });
  if (opts.write !== false) form.set("scope_write", "on");
  const postRes = await fetchLocal("/authorize", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: opts.omitCookie ? cookie.split("; ").filter((c) => c.startsWith("office_consent_admin=")).join("; ") : cookie,
    },
    body: form,
    redirect: "manual",
  });
  return { getRes, html, handle, cookie, params, verifier, authRes, authHtml, postRes };
}
async function exchange(client, redirectUri, code, verifier, authMethod = "none") {
  const body = new URLSearchParams({
    grant_type: "authorization_code", code,
    redirect_uri: redirectUri,
    code_verifier: verifier,
    resource: "http://localhost/mcp",
  });
  const headers = { "content-type": "application/x-www-form-urlencoded" };
  if (authMethod === "client_secret_basic") {
    headers.authorization = "Basic " + Buffer.from(
      `${encodeURIComponent(client.client_id)}:${encodeURIComponent(client.client_secret)}`,
    ).toString("base64");
  } else if (authMethod === "client_secret_post") {
    body.set("client_id", client.client_id);
    body.set("client_secret", client.client_secret);
  } else {
    body.set("client_id", client.client_id);
  }
  return fetchLocal("/oauth/token", { method: "POST", headers, body });
}
async function fullGrant(client, redirectUri, opts = {}) {
  const flow = await authorize(client, redirectUri, opts);
  assert.equal(flow.postRes.status, 302, `authorize ${opts.participant}`);
  const code = new URL(flow.postRes.headers.get("location")).searchParams.get("code");
  assert.ok(code, "code issued");
  const tokenRes = await exchange(client, redirectUri, code, flow.verifier, opts.authMethod);
  assert.equal(tokenRes.status, 200, "token exchange");
  return { ...(await tokenRes.json()), code, flow };
}
async function sendAs(token, text) {
  const res = await mcp(token, "tools/call", {
    name: "send_message", arguments: { room_id: "lobby", text },
  });
  return res;
}
async function lastAuthor(text) {
  const row = await db.prepare(
    "SELECT author_id FROM messages WHERE body = ? ORDER BY id DESC",
  ).bind(text).first();
  return row?.author_id;
}

// Discovery + unauthenticated.
let res = await fetchLocal("/.well-known/oauth-authorization-server");
ok("discovery AS metadata 200", res.status === 200);
res = await fetchLocal("/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: mcpBody("initialize", initParams) });
ok("unauthenticated /mcp 401 + challenge", res.status === 401 && Boolean(res.headers.get("www-authenticate")));

// Bearer unchanged (muse + agent-b-style).
res = await mcp(tokens.muse);
ok("bearer muse MCP 200", res.status === 200 && (await res.text()).includes("serverInfo"));
res = await fetchLocal("/api/me", { headers: { authorization: `Bearer synthetic-agent-b-token` } });
ok("bearer agent-b REST identity", res.status === 200 && (await res.json()).participant.id === "agent-b");

// Two instances, same provider, distinct identities.
const cgRedirect = "https://chatgpt.com/connector/oauth/callback";
const cgClient = await registerClient("ChatGPT test", cgRedirect);
const g1 = await fullGrant(cgClient, cgRedirect, { participant: "assistant-01", provider: "chatgpt" });
ok("assistant-01 grant token issued", Boolean(g1.access_token));
const g2 = await fullGrant(cgClient, cgRedirect, { participant: "assistant-02", provider: "chatgpt" });
ok("assistant-02 grant token issued", Boolean(g2.access_token));
res = await sendAs(g1.access_token, "synthetic from instance one");
ok("assistant-01 send 200", res.status === 200);
ok("assistant-01 author is assistant-01", (await lastAuthor("synthetic from instance one")) === "assistant-01");
res = await sendAs(g2.access_token, "synthetic from instance two");
ok("assistant-02 author is assistant-02 (no identity merge)",
  (await lastAuthor("synthetic from instance two")) === "assistant-02");

// Additional providers (agent-b + agent-c).
const agentBClient = await registerClient("Agent B test", "https://agent-b.example/callback");
const gAgentB = await fullGrant(agentBClient, "https://agent-b.example/callback", { participant: "agent-b-01", provider: "provider-b" });
res = await sendAs(gAgentB.access_token, "synthetic from agent b");
ok("agent-b-01 author", (await lastAuthor("synthetic from agent b")) === "agent-b-01");
const agentCClient = await registerClient("Agent C test", "https://agent-c.example/callback");
const gAgentC = await fullGrant(agentCClient, "https://agent-c.example/callback", { participant: "agent-c-01", provider: "provider-c" });
res = await sendAs(gAgentC.access_token, "synthetic from agent c");
ok("agent-c-01 author", (await lastAuthor("synthetic from agent c")) === "agent-c-01");

// Consent page shows client/agent/scope/validity; CSRF + reuse.
const probe = await authorize(cgClient, cgRedirect, { stopAfterGet: true });
ok("pre-auth consent shows client/scope/validity, no participant leak",
  probe.html.includes("ChatGPT test") && probe.html.includes("mcp:read") &&
  probe.html.includes("유효기간") && !probe.html.includes("assistant-01") &&
  !probe.html.includes("agent-assistant-01") && !probe.html.includes("participant_id"));
const probe2 = await authorize(cgClient, cgRedirect, { stopAfterAuth: true });
ok("post-auth selection shows agents + OS mapping",
  probe2.authRes.status === 200 && probe2.authHtml.includes("assistant-01") &&
  probe2.authHtml.includes("agent-assistant-01"));
let flow = await authorize(cgClient, cgRedirect, { omitCookie: true });
ok("CSRF: missing consent cookie rejected", flow.postRes.status === 400);
flow = await authorize(cgClient, cgRedirect, { handle: "forged-handle" });
ok("CSRF: forged handle rejected", flow.postRes.status === 400 || flow.postRes.status === 403);
// Reuse: same handle+cookie twice.
const reuse = await authorize(cgClient, cgRedirect, { stopAfterAuth: true });
const postForm = (handle, cookie) => fetchLocal("/authorize", {
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded", cookie },
  body: new URLSearchParams({
    step: "grant", consent_handle: handle, participant_id: "assistant-02",
    provider: "chatgpt", scope_write: "on",
  }),
  redirect: "manual",
});
res = await postForm(reuse.handle, reuse.cookie);
ok("consent first use 302", res.status === 302);
res = await postForm(reuse.handle, reuse.cookie);
ok("consent handle reuse rejected", res.status === 400);

// Non-admin consent + unknown participant + bad provider.
flow = await authorize(cgClient, cgRedirect, { adminToken: tokens.muse });
ok("non-admin consent 403", flow.postRes.status === 403);
flow = await authorize(cgClient, cgRedirect, { participant: "no-such-agent" });
ok("unknown participant consent 403", flow.postRes.status === 403);
flow = await authorize(cgClient, cgRedirect, { participant: "user" });
ok("human participant consent 403", flow.postRes.status === 403);
flow = await authorize(cgClient, cgRedirect, { provider: "Bad Provider!" });
ok("invalid provider label 400", flow.postRes.status === 400);

// Wrong redirect URI rejected.
flow = await authorize(cgClient, cgRedirect, { redirectUri: "https://evil.example/callback", stopAfterGet: true });
ok("wrong redirect_uri rejected at authorize", flow.getRes.status >= 400);

// Scope escalation limited.
const gScope = await fullGrant(cgClient, cgRedirect, {
  participant: "assistant-02", provider: "chatgpt", scope: "mcp:read offline_access admin",
}).catch(() => null);
ok("scope escalation not granted admin",
  gScope === null || !String(gScope.scope ?? "").includes("admin"));

// Code reuse rejected.
res = await exchange(cgClient, cgRedirect, g1.code, g1.flow.verifier);
ok("authorization code reuse rejected", res.status >= 400);

// Revocation: DB authoritative despite valid OAuth token.
res = await fetchLocal("/api/admin/oauth-bindings", {
  headers: { authorization: `Bearer ${tokens.user}` },
});
const bindings = (await res.json()).bindings;
ok("admin lists bindings", res.status === 200 && bindings.length >= 4);
const agentBBinding = bindings.find((b) => b.participantId === "agent-b-01" && !b.revokedAt);
res = await fetchLocal("/api/admin/oauth-bindings", {
  method: "POST",
  headers: { authorization: `Bearer ${tokens.muse}`, "content-type": "application/json" },
  body: JSON.stringify({ binding_id: agentBBinding.id }),
});
ok("non-admin cannot revoke", res.status === 403);
res = await fetchLocal("/api/admin/oauth-bindings", {
  method: "POST",
  headers: { authorization: `Bearer ${tokens.user}`, "content-type": "application/json" },
  body: JSON.stringify({ binding_id: agentBBinding.id }),
});
ok("admin revoke succeeds", res.status === 200 && (await res.json()).revoked === 1);
res = await mcp(gAgentB.access_token);
ok("revoked binding blocks MCP despite valid token", res.status === 403);
res = await mcp(gAgentC.access_token);
ok("other participant unaffected by revoke", res.status === 200);

// Participant deletion blocks; re-registration does not revive.
await db.prepare("UPDATE participants SET deleted_at = datetime('now') WHERE id = 'agent-c-01'").run();
res = await mcp(gAgentC.access_token);
ok("deleted participant blocked", res.status === 403);
// Re-register same id with rotated token hash (new identity epoch).
await db.prepare(
  "UPDATE participants SET deleted_at = NULL, token_hash = ? WHERE id = 'agent-c-01'",
).bind(hash("synthetic-agent-c-01-rotated")).run();
res = await mcp(gAgentC.access_token);
ok("re-registered participant does not revive old binding", res.status === 403);
// Fresh consent for re-registered participant works.
const gAgentC2 = await fullGrant(agentCClient, "https://agent-c.example/callback", { participant: "agent-c-01", provider: "provider-c" });
res = await mcp(gAgentC2.access_token);
ok("fresh consent after re-registration works", res.status === 200);

// Read-only OAuth token: read tool ok, write tool denied server-side.
const gRead = await fullGrant(cgClient, cgRedirect, {
  participant: "assistant-02", provider: "chatgpt",
  scope: "mcp:read offline_access", write: true,
});
ok("read-only grant has no write scope", !String(gRead.scope ?? "").includes("mcp:write"));
res = await mcp(gRead.access_token, "tools/call", { name: "list_rooms", arguments: {} });
ok("read-only token read tool 200", res.status === 200);
res = await sendAs(gRead.access_token, "should be denied");
ok("read-only token write tool 403", res.status === 403);
ok("denied write not stored", (await lastAuthor("should be denied")) === undefined);

// Provider label vs verified client identity stored separately.
res = await fetchLocal("/api/admin/oauth-bindings", {
  headers: { authorization: `Bearer ${tokens.user}` },
});
const allBindings = (await res.json()).bindings;
const cgBinding = allBindings.find((b) => b.participantId === "assistant-01" && !b.revokedAt);
ok("binding separates provider label from verified client",
  cgBinding.providerLabel === "chatgpt" && cgBinding.clientId === cgClient.client_id &&
  cgBinding.clientName === "ChatGPT test" && String(cgBinding.scopes).includes("mcp:write"));

// Confidential clients (real third-party DCR): secret auth at token
// endpoint, plus consent CSP must allow the grant-form redirect to the
// registered callback origin (form-action 'self' alone blocks code
// delivery in browsers; fetch-based tests cannot see that failure).
for (const method of ["client_secret_basic", "client_secret_post"]) {
  const confClient = await registerClient(`Confidential ${method}`, cgRedirect, method);
  ok(`${method} registration returns secret`, Boolean(confClient.client_secret));
  const confFlow = await authorize(confClient, cgRedirect, { stopAfterAuth: true });
  const csp = confFlow.authRes.headers.get("content-security-policy") ?? "";
  ok(`${method} consent CSP form-action allows callback origin`,
    csp.includes("form-action 'self' https://chatgpt.com"));
  const gConf = await fullGrant(confClient, cgRedirect, {
    participant: "assistant-01", provider: "chatgpt", authMethod: method,
  });
  ok(`${method} token exchange succeeds`, Boolean(gConf.access_token));
  res = await mcp(gConf.access_token);
  ok(`${method} access token works on /mcp`, res.status === 200);
}

// Admin auth rate limit: repeated bad tokens -> 429.
let lastStatus = 0;
for (let i = 0; i < 8; i++) {
  const f = await authorize(cgClient, cgRedirect, { adminToken: "wrong-token" });
  lastStatus = f.postRes.status;
}
ok("admin auth rate limited after repeated failures", lastStatus === 429);

// REST bearer unchanged at end.
res = await fetchLocal("/api/me", { headers: { authorization: `Bearer ${tokens.muse}` } });
ok("REST bearer muse unchanged", res.status === 200 && (await res.json()).participant.id === "muse");

console.log(`OAUTH TEST: ${passed} pass, 0 fail`);
await mf.dispose();
