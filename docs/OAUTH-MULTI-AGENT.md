# Multi-agent OAuth (multiple providers / multiple instances)

Status: implemented + locally tested in isolated copy. NOT deployed.
Production unchanged; OAUTH_KV absent = OAuth disabled, Bearer-only.

## Identity model
- Identity = participant row. Provider is metadata only.
- Same provider, multiple accounts/instances = separate participants
  (assistant-01, assistant-02, agent-b-01, agent-c-01). Adding an agent needs
  only: OS Agent Registry approval -> admin invite (participant) ->
  optional agent_mappings row -> OAuth consent. No code change,
  no redeploy.
- OS Agent ID is agent_mappings, separate from OAuth. A grant never
  creates a mapping and never inherits personal-memory scope.
  Registry approval precedes registration; access scope follows the
  approved registry entry only.
- Subject (userId) = participantId, unique per instance. Client,
  grant, subject, participant, OS Agent ID are distinct records;
  MCP requests re-verify props + verified token facts (clientId,
  userId) + active DB binding + participant state every time.

## Consent (/authorize)
- Provider consent transaction: browser-bound one-time handle
  (CSRF + reuse protection), describeConsent facts shown: client
  name/id, redirect host (loopback warning), requested vs granted
  scope (mcp, +offline_access only if requested; escalation dropped),
  validity (access 1h, refresh 30d, DB revoke = immediate block).
- Admin explicitly selects target participant (eligible agents only,
  OS mapping shown) and enters provider label + admin token
  (memory-only verification). Non-admin/unknown/human target = 403.
- Future login session: validateAdminSession() hook in src/oauth.ts;
  implement server-issued admin session cookie validation there and
  consent skips token entry. Currently stub (null), auth unchanged.

## Revocation (DB-authoritative)
- oauth_bindings (migration 0023): participant, client, subject,
  provider, participant_token_hash snapshot, granted_by/at,
  revoked_at/by.
- Admin: GET /api/admin/oauth-bindings;
  POST /api/admin/oauth-bindings {binding_id} or
  {participant_id, client_id?} to revoke.
- Revoked binding blocks MCP even if OAuth token still valid in KV,
  KV restored from backup, or participant re-registered
  (token_hash rotation breaks snapshot match). Fresh consent needed.
- Participant deletion also blocks immediately. Independent
  grant/revoke per participant+client; re-consent replaces prior
  active binding for same participant+client.

## Bearer preservation
Muse/AgentB participant Bearer tokens work unchanged on REST and
/mcp (resolveExternalToken). OAuth only adds a path for providers
that cannot present a static Bearer token.

## Production checklist (separate approval required)
1. Create KV namespace, bind OAUTH_KV in wrangler configs.
2. Apply migration 0023 via reviewed runner (backup first).
3. Invite each participant (assistant-01, agent-b-01, ...) as non-admin
   agent; set agent_mappings only per approved registry scope.
4. Deploy; live-verify discovery, consent, revoke, Bearer regression.
5. Per-provider client registration + consent by human admin.
Rollback: remove OAUTH_KV binding (OAuth off, Bearer intact) or
revoke bindings / delete participant. Migration is additive.

## Limitations
- Real third-party provider connections unverified; DCR+PKCE local only.
- CIMD disabled (needs global_fetch_strictly_public flag).
- Consent form minimal; canonical resource URL fixed in src/oauth.ts.
- Token-hash rotation (re-invite) invalidates OAuth bindings by
  design; re-consent required.

## Environment separation (CI audience fix, 2026-12-13)

Canonical OAuth resource/audience is per-environment via
`OAUTH_RESOURCE` var: production default
`https://your-office.example.workers.dev/mcp`, local/CI
`http://localhost/mcp` (wrangler.test.jsonc). Audience validation is
always enforced against the environment's own resource; tokens from
one environment never validate in another. `wrangler.test.jsonc`
intentionally does NOT bind OAUTH_KV, so e2e/dev run Bearer-only;
`test/oauth.mjs` binds OAUTH_KV + localhost resource in Miniflare.
`test:oauth` is part of `npm run check` / CI.

## Consent hardening

Two-step consent: step 1 admin authentication only (no participant
or OS Agent ID data rendered), step 2 participant/scope selection
after a short-lived HMAC-signed consent-auth cookie. Admin auth
failures rate limited (5/10min per IP, 20/10min global, in-memory
per instance — edge rate limiting still recommended in production).
Scopes `mcp:read` / `mcp:write` granted as subset of requested
(legacy `mcp` = read+write), enforced server-side per MCP tool;
read-only tokens are denied write tools with 403. Provider label
(admin-entered metadata) is stored/displayed separately from the
verified OAuth clientId/clientName.

Future admin session (issue #5): cookie `office_admin_session`,
HttpOnly, Secure, SameSite=Lax, Path=/, Max-Age 12h, opaque id;
server stores only SHA-256 hash + participant + expiry + revoked_at.
`validateAdminSession()` is the integration point; stub returns
null today, consent falls back to admin token entry.

## Restore procedure (KV/D1) — revocation resurrection prevention

DB bindings are authoritative for KV restore and participant
re-registration (token-hash snapshot). The one case code cannot
detect alone is D1 restored to a point BEFORE a revocation, which
also restores the binding to active. Mandatory procedure:

1. Before any D1 Time Travel restore / SQL import, record current
   revoked bindings (admin API list) and the restore bookmark.
2. Keep OAuth ingress closed during restore (unbind OAUTH_KV or
   emergency stop) until step 3 completes.
3. After restore, re-apply every revocation recorded in step 1
   (revoke API), audit all active bindings against the approved
   registry, rotate participant tokens for any doubt, and only
   then reopen. Never reopen on restored state unverified.
4. KV restore alone is safe: DB binding check still blocks revoked
   grants. Participant re-registration is safe: token-hash snapshot
   mismatch keeps old bindings dead; fresh consent required.

## Registration readiness (no accounts created yet)

Prepared identities, each requiring separate approval for invite +
mapping + consent; no personal-memory inheritance:

| Participant | OS Agent ID | Provider label | Notes |
|---|---|---|---|
| assistant-01 | agent-assistant-01 | provider-a | first account of provider A |
| agent-b-01 | agent-b-01 | provider-b | first account of provider B |
| agent-c-01 | agent-c-01 | provider-c | first account of provider C |
| assistant-02… | agent-assistant-02… | provider-a | additional accounts, same pattern |
| agent-c-02… | agent-c-02… | provider-c | additional accounts, same pattern |

Multiple independent plugins/OAuth clients on the same server are
supported: each registration gets its own clientId, consent binds
client+participant, revocation is per binding (participant and/or
client), and identities never merge across clients or instances.
