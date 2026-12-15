# Pull Task Pool — step 1: planning proposals

Design adopted in lobby #264/#266/#268/#270. This step is deliberately
the smallest authority-free slice; later steps (manifest v2, eligible
claim, dependency/priority, reviewer separation) are separate PRs.

## What a proposal is

`planning_proposals` (migration `0034`; `0030`–`0033` stay reserved
for the PR #22 port units) is a planning record only:

- Fields: title, body, optional project id, proposer, status
  (`proposed`/`withdrawn`), optional idempotency `client_request_id`.
- No assignee, claim, lease, manifest or approval columns, and the
  API rejects authority-shaped fields instead of ignoring them.
- Registering a proposal creates no task, approval or outbox delivery,
  and there is no claim/convert route. The response carries
  `executable: false` so clients cannot mistake it for pool work.

## Who may do what (fail-closed)

- `POST /api/proposals`: human operator only. AI proposal creation is
  forbidden (`403 proposal_creation_not_authorized`) until project
  membership and a scoped policy exist and are separately approved.
  Role metadata (`#11`) is matching metadata, never authority.
- `GET /api/proposals`: operator sees all; anyone else sees only
  their own (currently none for agents).

## Unchanged

The approved assigned-task path is untouched: operator-only
`createTask`, human-admin `kind=task` approval, manifest v1 digest
binding, claim fence/lease, `dispatcher_enabled=0`. Converting a
proposal into executable work, if ever, goes through that path by a
separate explicit operator action — never automatically.

## Safety invariants for later steps (from #266/#268)

- Unknown side effects never return to a pool automatically;
  `blocked(execution_unknown)` + operator release only.
- `reviewer_exclusion` covers creator, claimer and proxy executor.
- Preferred grace + eligibility hard filters + per-agent in-progress
  caps are evaluated inside the single atomic claim update
  (fastest ≠ best); availability escalation prevents pool stalls.

## Step 2a: pure eligibility evaluation (lobby #301)

`src/eligibility.ts` is the reusable hard-filter layer for the later
eligible-claim step, with synthetic tests in `test/eligibility.mjs`.
It is a pure function: no DB, HTTP route or manifest is touched, and
nothing calls it yet, so the approved assigned-task path and manifest
v1 behave exactly as before (`selectAssignee` is unchanged and stays
the only assignment path).

`evaluateEligibility(task, candidates, { now, claimMode?, requireAutonomous? })`
returns, per candidate, `eligible`, every failed check in evaluation
order (the first is the deciding reason), a priority `tier` (0 = fully
autonomous, 1 = needs an approval card), and the `requiresApproval` /
`requiresVerification` flags, plus the deterministically ranked
eligible ids and `selectAssignee`-shaped `selected` / `rejected`.
`now` is an explicit input, so the same inputs always produce the same
result; `claimMode: "assisted"` or `requireAutonomous: false` is the
only way a `card_required` action becomes eligible, and
`requireAutonomous: true` always wins.

Dimension → reason code:

| Dimension | Rule | Reason |
| --- | --- | --- |
| Authority | explicit `authorized` only | `not_authorized` |
| Roles | matching filter; a matching role never grants | `role_not_matched` (`role_metadata_not_authority` records the non-grant) |
| Capabilities | required ⊆ verified; unknown is unverified | `missing_capability:<names>` |
| Availability / quota | inside window, headroom left | `unavailable`, `no_quota_headroom` |
| Concurrent claims | `activeClaims >= maxConcurrentClaims` (candidate cap, else the task default) | `active_claims_at_cap` |
| Concurrent claims (defect) | a declared cap / active count that is not a finite non-negative number | `max_concurrent_claims_invalid`, `active_claims_invalid` |
| `assigned` | designated assignee only | `assigned_to_other` |
| `preferred` | preferred only while `now < preferredUntil` | `preferred_grace_active` |
| reviewer separation | author, claimer, proxy executor excluded | `author_excluded`, `reviewer_excluded` |
| `unavailable` action | ineligible in every claim mode | `action_unavailable:<action>` |
| `unverified` action | ineligible for an autonomous claim; an assisted claim needs `allowUnverified` | `action_unverified:<action>` |
| `card_required` action | ineligible for an autonomous claim (`claimMode: "autonomous"` or `requireAutonomous: true`); ranked below autonomous candidates on an assisted claim | `action_card_required:<action>` |
| missing / unknown profile | treated as unverified, never autonomous | `action_unverified:<action>`, `action_profile_invalid:<action>` |

A required action with no verified profile for that candidate is
`unverified`, an unknown capability is not free skill, and a
defective task (unknown mode, `assigned` without an assignee,
`preferred` without a bounded window, a declared claim cap that is not
a finite non-negative number) admits nobody
(`task_configuration_invalid`) instead of falling back to open. An
unknown `claimMode` is defective the same way (`claim_mode_invalid`):
it never falls back to `autonomous` or `assisted`, so a bad value can
never widen `card_required` work into an eligible claim. A `null` or
absent candidate cap falls back to the task default, and with no task
default it is uncapped; an absent `activeClaims` means 0. Anything else
that is not a finite non-negative number fails closed rather than
running uncapped.
Action profiles are verified evidence about the claimer, not a task
field, so this PR adds no schema: the later claim step decides where
it reads them from.

## Step 2b: manifest v2 candidate validation (lobby #310/#323/#335, multi-window #347/#348)

`src/manifest-v2.ts` is the pure, fail-closed validator for the
manifest v2 *candidate* contract, with synthetic tests in
`test/manifest-v2.mjs`. Like step 2a it adds no DB column, migration,
HTTP route or permission, and nothing calls it yet: `validateManifest`,
`digest`, the v1 approval/claim path and `selectAssignee` behave
exactly as before. Since the #347/#348 specification the quota half of
the contract is multi-window: a candidate carries one snapshot per
window the **server policy** requires, instead of the single `quota`
object PR #40 shipped.

A v2 candidate is the untrusted document a later pool step composes
from a proposal: the work key, the fencing `generation`, the policy
claim ceiling, and one entry per candidate with its actual executor,
the `quotas` snapshots of its required windows and claim state.
`validateManifestV2(input, { quotaPolicy, currentGeneration?,
allowQuotaUnknown?, now? })` returns `executable: false` in every
outcome, the document `issues`, one verdict per candidate (`issues`,
`reasons`, `claimable`, `effectiveMaxConcurrentClaims`,
`remainingClaims`, `requiredWindows`, `quotaWindows`), the `claimable`
ids in input order, and the `normalized` contract, which is `null`
whenever the document is defective. `quotaPolicy` is the server's
required-window policy and is mandatory: the validator has no
"no policy" mode, because a missing policy would read as "no limit".
The independent review of #340 asked for the fail-open gaps closed
below: a defective document must never leave a sibling claimable, and
one quota capacity must never be described twice with two different
answers.

### A v2 candidate is never executable

`executable` must be declared `false` and `claimPath` must be
`"v1_approval"`; a missing field, a `true`, a string or any other path
is a defect, not a flag to switch on. `approvalRef` may only be
`null`: a document that carries an approval reference is
a `approval_self_declared` defect. Execution therefore still requires
the v1 approval/claim path, and merging this validation approves
nothing.

### `authorized` is server-computed

`authorized` must be declared as an explicit boolean, but the document
never supplies its value: it is a **server-computed** verdict (the
server decides that this participant is approved for this work key). A
candidate's self-submission of `authorized: true` is matching input
only and is never trusted as authority; the pool composition step must
overwrite it from the server's own record before a claim is decided,
and a document that only carries self-declared authority admits
nobody. A missing field is `authorized_missing` and a non-boolean is
`authorized_invalid`, both of which make the whole document defective.

### Shape rules (fail-closed)

| Contract | Rule | Reason |
| --- | --- | --- |
| Version | `schemaVersion` exactly `"2.0"`; a v1 manifest is not accepted here | `schema_version_missing` / `schema_version_invalid` |
| Fields | only the declared document, candidate, executor and quota fields | `unknown_field:<scope>.<name>` |
| Identity | `workKey` (lowercase id with `:`), `revision` and `generation` positive integers | `work_key_invalid`, `revision_invalid`, `generation_invalid` |
| Mode | `assignmentMode` is `open` / `preferred` / `assigned` | `assignment_mode_invalid` |
| Policy cap | `policyMaxConcurrentClaims` positive integer | `policy_max_concurrent_claims_invalid` |
| Candidate cap | positive integer, or explicit `null` for the policy cap | `max_concurrent_claims_missing` / `max_concurrent_claims_invalid` |
| Active claims | non-negative integer, explicitly declared | `active_claims_missing` / `active_claims_invalid` |
| Authority | `authorized` explicit boolean; a document never grants it | `authorized_missing` / `authorized_invalid` |
| Executor | `actualExecutor` = provider, `accountAlias`, `quotaGroupId`, `model`, each non-secret | `executor_missing`, `executor_alias_invalid`, `executor_provider_invalid`, `executor_quota_group_invalid`, `executor_model_invalid`, and `*_secret_shaped` for each field |
| Quota | `quotas`: one entry per required window, each with `quotaGroupId`, `window` (`5h`/`daily`/`weekly`/`monthly`), `status`, `source`, `observedAt`, `snapshotId` | `quotas_missing`, `quotas_invalid`, `quota_entry_missing`, `quota_entry_invalid`, `quota_group_invalid`, `quota_window_invalid`, `quota_status_invalid`, `quota_source_invalid`, `quota_observed_at_invalid`, `quota_snapshot_invalid`, `quota_reset_at_invalid` |
| Window set | exactly the server policy's windows: no window missing, repeated, or outside the policy | `quota_window_missing:<window>`, `quota_window_duplicate:<window>`, `quota_window_not_required:<window>`, `quota_single_window_bypass:<window>` |
| Provider policy | caller-supplied, trusted, and never read from the document | `quota_policy_missing`, `quota_policy_invalid`, `quota_policy_window_invalid:<provider>`, `quota_policy_window_duplicate:<provider>`, `quota_policy_required_windows_empty:<provider>`, `quota_policy_provider_unsupported:<provider>` |
| Claim state | one of `running`, `interrupted_quota`, `interrupted_unknown`, `superseded`, `completed`, `failed` | `claim_state_missing` / `claim_state_invalid` |
| Fencing | a declared `generation` must equal `currentGeneration` when the caller passes it | `generation_not_current`, `current_generation_invalid` |
| Duplicates | one entry per participant | `duplicate_candidate:<id>` |
| Shared group | same `(quotaGroupId, window)` ⇒ same snapshot contents, across candidates and windows | `quota_group_snapshot_mismatch` |
| Snapshot id | one `snapshotId` ⇒ one snapshot, across groups and windows | `quota_snapshot_id_conflict` |

An issue anywhere makes the whole document unusable (`valid: false`,
`normalized: null`, nobody claimable); a defective document is never
read as an empty or open pool. A well-formed sibling of a defective
entry is reported `claimable: false` with the reason
`document_invalid`, so no verdict ever says "could claim" next to
`valid: false` (#340).

### Integers, effective min

Caps and counters are integers only. `1.5`, `NaN`, `Infinity`, a cap of
`0` and a negative counter are invalid, never rounded and never
"uncapped" — the same defect step 2a's eligibility evaluation reports.
The policy cap is a ceiling (#310): a candidate's own cap can only
lower it, `effectiveMaxConcurrentClaims = min(policy, candidate)`, and
`remainingClaims = effective - activeClaims`; the entry is blocked when
`remainingClaims <= 0`, and an over-cap count is reported, not clamped.

### Quota per required window (#323 §4, #347)

Every required window is evaluated on its own and all of them must pass
(AND) before an autonomous claim:

- A fresh `remainingFraction: 0` (or `status: "exhausted"`, which must
  carry `resetAt`) is a hard block for that window
  (`quota_exhausted:<window>`) until a new snapshot exists; a zero is
  exhausted even when the snapshot still calls itself `ok`, so it must
  carry `resetAt` too. A fraction belongs only to `ok`/`exhausted`;
  under `unknown`, `unsupported` or `stale` it would be a guess
  (`quota_remaining_fraction_unexpected`).
- `unknown`, `unsupported` and `stale` are neither 0 nor unlimited: a
  well-formed window is blocked as `quota_unknown:<window>`,
  `quota_unsupported:<window>` or `quota_stale:<window>` and only the
  caller's explicit `allowQuotaUnknown` (an operator decision on an
  assisted path, plus the platform approval step) makes it usable,
  flagged `requiresOperatorDecision`. That flag never opens an
  `exhausted` window.
- A low but positive remainder is not a block; ranking on it is the
  later step's job. Each window keeps `resetAt`, `observedAt` and
  `snapshotId` in the normalized result so a claim can record which
  snapshot it used and when it was observed (TOCTOU recheck stays the
  claim step's duty).
- The executor and every snapshot must name the same `quotaGroupId`
  (`quota_group_mismatch`), so a shared account group is counted once.
  TTL for `stale` is a policy value, not hard-coded here.
- Two entries that name the same `(quotaGroupId, window)` — in one
  candidate or across candidates — are describing the same capacity
  and must carry the same snapshot (`snapshotId`, `status`,
  `remainingFraction`, `resetAt`, `observedAt`, `source`); any
  disagreement such as `ok 0.7` for one and `exhausted` for the other
  is a document defect (`quota_group_snapshot_mismatch`), never a
  ranking question. A reused `snapshotId` must likewise describe one
  snapshot (`quota_snapshot_id_conflict`), so two groups or windows
  cannot share an id. Both defects make the document unusable and
  nobody claimable (#340).
- The per-candidate decision also carries `quotaWindows`: one
  `{ window, status, effectiveStatus, remainingFraction, resetAt,
  blockReason, requiresNewSnapshot, requiresOperatorDecision }` entry
  per required window in policy order, so a caller needs no string
  parsing to see which limit binds.

### The required window set is server policy (#342/#347/#348)

A provider can enforce several windows at once — an Anthropic-style
account has both a `5h` session limit and a `weekly` limit — and a
candidate that reports only one of them could claim headroom the other
has already spent. The window set therefore comes from a **server
policy input**, `validateManifestV2(input, { quotaPolicy })`, kept
apart from the untrusted document:

```ts
quotaPolicy: { providers: { agent-b: ["5h", "weekly"] } }
```

- `providers` maps a provider id to every window that provider's
  account enforces, in the order reported back. The candidate supplies
  observations only; it can never name the required set.
- A candidate's `quotas` must contain **exactly** that set: one
  snapshot per required window, no window missing (`quota_window_missing:<window>`),
  none repeated (`quota_window_duplicate:<window>`), and none outside
  the policy (`quota_window_not_required:<window>`). Reporting a single
  window of a two-window provider is the bypass attempt
  (`quota_single_window_bypass:<window>`); so is the old single `quota`
  object, which is now an unknown field (`unknown_field:candidate.quota`).
  Every one of these is a document defect: `valid: false`,
  `normalized: null`, every `candidates[].claimable: false`.
- Missing or unsound policy fails closed instead of meaning "no limit":
  `quota_policy_missing`, `quota_policy_invalid` (not an object, a bad
  provider id, a non-list entry), `quota_policy_window_invalid:<provider>`,
  `quota_policy_window_duplicate:<provider>`, and
  `quota_policy_required_windows_empty:<provider>` for an empty set. A
  provider the policy does not cover is `quota_policy_provider_unsupported:<provider>`
  on that candidate, because no required set can be satisfied.
- A document that carries `requiredWindows` — at document or candidate
  level — is refused as an unknown field, so the policy cannot be
  overridden from inside the document.

### Reset reached is not `ok`

An `exhausted` window is never promoted by the clock. When the caller
passes `now` and a blocked window's `resetAt` has passed, the window
stays blocked as `quota_exhausted:<window>` and additionally reports
`quota_reset_requires_new_snapshot:<window>` with
`requiresNewSnapshot: true`: the next step must take a new `observedAt`
snapshot before that window can count again. `now` must itself be a real
ISO-8601 instant (`now_invalid`). Recomposing the same exhausted
snapshot with a later observation time is a lie the pool must not
accept, so composition never rewrites `observedAt` without a real
observation.

### Executor aliases and reviewer separation

`actualExecutor` records provider, `accountAlias`, `quotaGroupId` and
model — the identity a later reviewer exclusion compares against
(#323). Every one of those fields, and the quota's `quotaGroupId` and
`snapshotId`, is non-secret by rule: no credential prefix (`sk-`,
`ghp_`, `xoxb-`, JWT-like, …), no email shape (`@`, `/`, `:`,
whitespace outside the pattern), so a token, session value or address
cannot enter a task record through any identity field (#340:
`executor_provider_secret_shaped`, `executor_alias_secret_shaped`,
`executor_quota_group_secret_shaped`,
`executor_model_secret_shaped`, `quota_group_secret_shaped`,
`quota_snapshot_secret_shaped`).

### Timestamps are calendar-exact

`observedAt` and `resetAt` must be ISO-8601 instants with a `Z` or a
`±hh:mm` offset, and must name a real calendar instant: `2026-02-30T00:00:00Z`,
`2026-04-31T…` or `2026-12-14T24:00:00Z` are defects
(`quota_observed_at_invalid`, `quota_reset_at_invalid`) even though a
`Date` parser would quietly roll them into the next month or day. A
real leap day (`2028-02-29`) and fractional seconds are accepted.

### Interruption, superseded and fencing

Only `running` is claimable. `interrupted_quota`, `interrupted_unknown`
and `superseded` entries must declare `autoResume: false` explicitly
(`auto_resume_missing`), and `autoResume: true` is refused anywhere
(`auto_resume_not_allowed`): a quota reset or a recovered session never
resumes work on its own. `completed` and `failed` are reported, not
claimable. `generation` is the task's monotonic fence; when the caller
passes the current one, an older document is refused
(`generation_not_current`) instead of overwriting a replacement.

### Out of scope

No schema, migration, route, claim update, ranking, reviewer-exclusion
query, usage registry read or approval flow is added here. Step 2a's
`evaluateEligibility` remains the place where availability, caps,
rankings and claim modes are decided; this module only makes sure the
candidate document itself is well formed, integral and non-executable.

## Step 3: the atomic eligible claim, fencing and `actualExecutor` (lobby #353/#355)

`src/pool.ts` + migration `0035` are the first pool step that owns state:
the work item, the server-side executor facts, the per-work
authorization and the proxy delegation. Step 2a/2b stay pure; nothing
here changes `tasks`, manifest v1, the approval flow, `selectAssignee`
or the dispatcher, and a pool item never enters `delivery_outbox`.

The pool is **off by default**: `system_flags.pool_claims_enabled` starts
at `0`, and claim / heartbeat / complete / release answer
`503 pool_disabled` until an operator turns it on. Registration of work,
executors, authorization and delegation is operator-only and grants no
execution by itself. Local tests flip the flag explicitly; a live
activation is an operator decision, not a side effect of merging this
code.

### Tables (migrations 0035–0036, `0030`–`0033` stay reserved)

| Table | Holds | Never holds |
| --- | --- | --- |
| `pool_tasks` | one offered work revision: mode, required roles/capabilities/actions, author, exclusion lists, caps, `side_effects`, and the claim state (`claim_id`, `fence_generation`, `claimed_by`, `actual_executor_id`, `account_pool`, `quota_group_id`, lease, `terminal_reason`) | a manifest, an approval reference, or a v1 task id |
| `pool_executors` | the **server-side** facts a claim reads: owner participant, provider/model, `account_pool`, `quota_group_id`, roles, capabilities, approval profiles, `available`, `quota_headroom`, caps, `registry_revision` | anything supplied by the claim request |
| `pool_authorizations` | explicit `authorized = 1` per `(work_key, participant_id)` with a `policy_ref`, revocable | a self-declared grant |
| `pool_delegations` | a proxy participant bound to an executor it does not own, under a human-admin `delegation` approval, with its own expiry and revocation | work the approval did not name |
| `pool_quota_policies` | the **server policy** per provider: required quota windows and the snapshot freshness TTL | a window set supplied by a candidate or claim request |
| `pool_quota_snapshots` | one server-recorded observation per shared `(quota_group_id, window)`: status, remaining fraction, reset/observed instants, snapshot id, source | a fabricated fraction for `unknown`/`unsupported`, or a second row for the same group and window |

`quota_headroom` defaults to **0**: an executor that never reported
headroom cannot claim. `disabled` and unregistered executors fail the
same way — the pool never reads "absent" as "unlimited".

Multi-window quota (#389) is wired into the claim predicate on top of
that kill switch: the operator registers the provider policy
(`POST /api/pool/quota-policies`) and per-group snapshots
(`POST /api/pool/quota-snapshots`), and a claim needs **every**
required window present, fresh within the policy TTL and `ok` with
positive remaining fraction (AND). A missing policy, a missing
window, `exhausted`, `unknown`, `unsupported` or a stale snapshot each
refuse the claim with a per-window reason (`quota_exhausted:weekly`
and friends); reporting only the healthy window cannot open a claim.
One snapshot row serves the whole shared group, a stale observation
cannot overwrite a fresher one, and one snapshot id cannot describe
two groups or windows. The claim records the snapshots it relied on
in `quota_snapshot_refs` for audit. `stale` is derived from
`observed_at` against the TTL, never stored.

### The claim is one statement

`UPDATE pool_tasks SET ... WHERE ... RETURNING *` carries every
dimension the pool owns: the enabled flags, the work deadline
(`expires_at` must still be in the future; `recoverPoolLeases`
terminalizing an overdue row as `blocked(task_expired)` is bookkeeping,
not the authority), the claimable state (or a
reclaim of an expired, side-effect-free retryable claim), assignment
mode, caller and executor authorization, the live delegation, roles,
capabilities, availability, quota headroom, the per-executor and
per-claimer concurrent-claim caps, the action approval profiles and the
reviewer-exclusion lists joined against the executor record, plus a
live join against every executor identity an excluded participant has
registered since — the registration-time snapshot alone would let a
later-registered shared account pool or quota group claim its own
review. Two racing
claimers cannot both match, so exactly one wins and the others get
`409`; the diagnosis endpoint-side (`refusalReason`) only names the
dimension that refused, it never decides.

`fence_generation` increments on every claim and `claim_id` is minted
with it. Heartbeat, complete, release and resolve each present both
inside their own guarded `UPDATE`; a stale pair matches no row and
answers `409 stale_fence`, so a superseded claimer cannot overwrite the
replacement. Reads never return a live `claim_id` (the v1 rule): only
the winner, or an exact `claim_request_id` replay by its holder, learns
the fence.

### Unknown side effects never return to the pool

Release is the only path back to `pending`, and it requires the work's
own `side_effects = 'none'` **and** an explicit `side_effects: "none"`
report. A missing field, `"unknown"` or any other value becomes
`blocked(execution_unknown)`, and only an operator `resolve` can re-pool
it. A clean report still blocks when the work itself declared effects
(`side_effects_declared`) or when no retries are left
(`retries_exhausted`), but those record nothing as executed, so an
operator may re-pool them. An expired lease follows the same rule:
side-effect-free work with retries left recovers with a counted retry,
work that declared effects blocks as `execution_unknown`.

A **clean** release keeps the retry open to the same identity. A blocked
one records the caller, the executor identity and its shared
`account_pool` / `quota_group_id` in the exclusion lists, so a later
claim must come from a different executor *and* a different account
pool — the executor identity, not the participant name, is what reviewer
separation compares (`#323`, `#355`).

### Proxy claims record two identities

`claimed_by` is the caller; `actual_executor_id`, `account_pool` and
`quota_group_id` come from the server-side executor record. When they
differ it is a proxy claim and requires a live `pool_delegations` row
whose `approval_ref` is an approved `delegation` approval decided by a
human administrator, scoped to that work key and unexpired. The claim
predicate re-reads the approval and the delegation on every attempt, so
revoking either one closes the path without touching existing claims.
The recorded `delegation_ref` is selected by the claim statement itself
under that same live predicate, so the stored evidence always names a
delegation that could admit the claim — never an expired, out-of-scope
or unapproved row a separate pre-read happened to pick first.

### Routes

| Route | Who | Notes |
| --- | --- | --- |
| `GET /api/pool` | any participant | pending/claimed work plus own rows; operator sees all |
| `POST /api/pool` | operator | register work; idempotent for identical terms, `409 pool_revision_conflict` otherwise |
| `GET /api/pool/:workKey` | any participant | one revision (`?task_revision=`); never returns `claimId` |
| `POST /api/pool/executors` | operator | upsert server-side executor facts; `409 stale_registry_revision` |
| `POST /api/pool/authorizations` | operator | grant/revoke one participant's authority for one work key |
| `POST /api/pool/delegations` | operator | bind an approved `delegation` approval |
| `POST /api/pool/delegations/:id` | operator | revoke a delegation |
| `POST /api/pool/:workKey/preview` | participant | read-only eligibility preview from server facts; non-authoritative, the claim still decides |
| `POST /api/pool/:workKey/claim` | participant | the atomic claim (flag-gated) |
| `POST /api/pool/:workKey/heartbeat` | claim holder | `claim_id` + `fence_generation` |
| `POST /api/pool/:workKey/complete` | claim holder | same fence |
| `POST /api/pool/:workKey/release` | claim holder | same fence; `side_effects` report |
| `POST /api/pool/:workKey/cancel` | operator | cancel offered work |
| `POST /api/pool/:workKey/resolve` | operator | `blocked` → `pending`/`failed`; the only operator re-pool |

### Fail-closed matrix

`503 pool_disabled` (flag off), `403 operator_required`,
`403 not_authorized` (no/revoked authorization for the caller or the
executor's owner), `403 delegation_not_approved`, `403 executor_unknown`,
`409 author_excluded` / `reviewer_excluded`, `409 assigned_to_other`,
`409 preferred_grace_active`, `409 role_not_matched`,
`409 missing_capability:<names>`, `409 unavailable`,
`409 no_quota_headroom`, `409 quota_policy_missing`,
`409 quota_missing:<window>` / `quota_exhausted:<window>` /
`quota_unknown:<window>` / `quota_unsupported:<window>` /
`quota_stale:<window>`, `409 active_claims_at_cap`,
`409 action_<profile>:<action>` for any action profile that is not
`autonomous`, `409 already_claimed`, `409 stale_fence`,
`409 lease_expired`, `409 task_blocked` / `task_completed` / `not_claimed`,
and on release `blocked(execution_unknown)` / `side_effects_declared` /
`retries_exhausted`.

### Verification and open items

`test/pool-claim.mjs` (in `npm run check`) drives the real HTTP routes
against a synthetic local D1: operator-only registration, concurrent
double claim (one winner), exact claim replay, stale fence on
heartbeat / complete / release / old generation, unknown and missing
side-effect releases, declared-effect work, expired-lease recovery,
proxy delegation (unapproved, scoped, revoked, live), author and
account-pool reviewer exclusion, every fail-closed dimension above, and
that the v1 task list and `delivery_outbox` stay empty.

MCP clients reach the same pool through `list_pool_work`,
`get_pool_work`, `preview_pool_eligibility`, `claim_pool_work`,
`heartbeat_pool_work`, `complete_pool_work` and `release_pool_work`.
These delegate to the exact functions the REST routes call, so the
flag gate, atomic predicate, fencing and quota windows cannot diverge
between transports. Operator registration (work, executors,
authorizations, delegations, quota policy/snapshots, cancel, resolve)
stays REST-only; MCP exposes no administrative methods. The preview
wires step 2a `evaluateEligibility` to the server-side facts and
reports `claimRefusal` mirroring the claim diagnosis, but it is
`authoritative: false`: it grants no authority, lease or fence, and a
race between preview and claim still resolves inside the claim.

Out of scope for this step, deliberately: ranking between multiple
eligible candidates (the preview evaluates one executor; it does not
select), manifest v2 adoption as the pool item document (needs a
policy claim-cap and generation semantics decision first), and any
live activation, remote migration or deploy.
