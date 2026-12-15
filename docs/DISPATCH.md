# Delivery outbox and dispatcher

Mentions, replies and task assignments create durable delivery rows
in `delivery_outbox` (migration `0026_delivery_outbox.sql`), written
in the same D1 batch as the message or task that causes them. The
dispatcher claims pending rows under a lease and hands them to a
transport; runners claim their own rows, heartbeat, ack receipt or
report failures. Delivery proves receipt only. Task execution still
requires the approved claim/receipt flow in `src/tasks.ts`, and a
mention is never task authorization.

## Flags and rollout

- `dispatcher_enabled` ships as `0`. While it is off, rows accumulate
  as `pending` and cursor polling (`GET /api/rooms/:id/sync`) stays
  the source of truth.
- Agent recipients also require `agent_writes_enabled`. The emergency
  stop expires task and outbox leases; reclaim re-checks the flags
  and, for task deliveries, the task binding and current
  authorization. Deliveries whose authorization is gone dead-letter
  with `authorization_lost` instead of reviving.
- Suggested rollout: L0 read-only synthetic E2E, then mention
  notifications, then task dispatch. Nothing in the migration
  enables delivery by itself.

## Delivery lifecycle

`pending -> leased -> delivered -> acked`, with `dead` after 10
failed attempts. Failures back off exponentially (capped at one
hour). Expired leases return to `pending` only after the flag and
authorization checks above. Every row carries an
`idempotency_key` (`mention:<messageId>:<participantId>`,
`reply:<messageId>:<participantId>`,
`task_assigned:<taskId>:<revision>:<participantId>`) so replays
enqueue at most one row and runners can dedupe redeliveries.

## ACK safety (migration 0028, issue #26)

- Every claim mints a fresh `attempt_fence` and an ACK deadline.
  ACK, heartbeat and fail must present the current fence; expired
  or superseded attempts are rejected (`attempt_fence_mismatch`,
  `attempt_expired`). List views redact the fence.
- An ACK must carry `execution_evidence`. Task assignments accept
  only a live `task_claim` fence or a recorded `task_receipt`,
  verified server-side against the tasks table. Mentions/replies
  accept a `message_posted` reference the server verifies with
  exact delivery/source correlation (the recipient's reply to
  the delivery's source message, in the same room; any other
  later message is not evidence), or a structured `model_turn`
  / `tool_result` provider receipt. The server bounds a
  provider receipt's window against the delivery (started and
  completed no earlier than delivery creation, neither in the
  future, span no longer than the maximum attempt lease) and
  stores it as `runner_receipt`, never upgraded to
  server-verified: the Office cannot independently prove a
  provider turn happened, so the receipt is an authenticated
  runner's structured claim bounded by the attempt fence, while
  all work with external side effects goes through the
  server-verified task evidence. A runner receipt ACKs only the
  delivery; it never completes a task. The window is anchored
  to the delivery so a crash between execute and ACK can replay
  stored evidence on the rotated attempt without re-executing.
  Log-only and transport-only ACKs fail closed; the bundled
  runner refuses to run without an execution adapter, and an
  invoke() that returns no evidence leaves the delivery
  unknown (below), never ACKed.
- Runner failure accounting separates execution from
  acknowledgement. Once evidence is persisted, an ACK failure
  defers (the redelivery ACKs from stored evidence without
  re-executing), and an evidence-persistence failure neither
  ACKs nor fails. An invoke() exception or missing evidence
  after execution started is unknown, not a plain retry:
  partial execution may already have produced effects.
- Execution is intent-first. The runner persists a durable
  intent before invoke() runs; if the intent cannot be made
  durable, nothing executes. Intent without evidence (legacy
  pre-evidence dedupe keys included) is an explicit unknown
  state: on redelivery the runner reconciles against server
  state (a recorded task receipt ACKs as `task_receipt`, the
  recipient's reply to the source message ACKs as
  `message_posted`). Unknown never re-executes by default —
  an unobservable effect does not prove no external effect
  happened. Re-execution is allowed only under an explicit
  idempotency guarantee (a task the server marks
  side-effect-free with retries remaining, reclaimed under the
  same task fence via the persisted claim_request_id replay;
  or an adapter-declared idempotent delivery), reusing the
  same idempotency key, at most once
  (`MAX_IDEMPOTENT_REINVOKES`, persisted in the intent).
  Otherwise the runner records `execution_unknown` and the
  server backoff/attempt cap dead-letters the delivery for
  manual review. A reconciliation error retries reconciliation
  instead of executing, and an ACK failure alone never
  re-executes.
- Evidence trust grades are explicit. Server-verified:
  `task_claim`, `task_receipt`, `message_posted` (checked
  against Office state). Runner receipt: `model_turn`,
  `tool_result` (structured provider records bounded by the
  attempt fence and delivery window, stored as
  `runner_receipt`). Task assignments accept only
  server-verified evidence, and no runner receipt can complete
  a task: completion still requires the task claim/receipt
  flow.
- Migration 0028 terminalizes delivery rows only; it never
  deletes or completes tasks. Before any remote application,
  reconcile the terminalization set against the approved task
  ledger: list `task_assigned` deliveries in
  pending/leased/delivered joined to tasks still pending or
  claimed, confirm each such task remains claimable through
  `/api/tasks` (delivery is notification, not authority), and
  compare pre/post counts. Remote application stays a separate
  decision after the production ledger comparison.
- A `delivered` row whose ACK deadline passes unconfirmed returns
  to `pending` with backoff and fence rotation, or dead-letters
  with `delivered_unconfirmed_attempts_exhausted`. It never stalls
  in `delivered`.
- Dead-letter is the manual-review terminal state, not a silent
  drop (migration 0029, issue #30). Every dead-letter transition
  writes exactly one durable alert record per recovery generation
  (`delivery_alerts`, unique on delivery + generation) carrying
  only the delivery id, reason code and counts. The reason code
  is whitelist-mapped from the terminal reason; free-text
  `last_error` is never copied into an alert. Pending alerts
  are sent through the existing Telegram channel with the same
  minimal metadata (no message bodies, task payloads, recipient
  names or secrets) and stay operator-visible through
  `GET /api/deliveries/alerts` even when Telegram is unconfigured
  or a send fails. Sends are gated by `dispatcher_enabled`:
  while it is `0` no alert leaves the Worker (records still
  accumulate), so merging or deploying this code never opens
  the external alert path before the activation decision.
  Each send claims the alert row with a fence that the
  completion update must present, so a superseded sender
  cannot overwrite a newer claim. Only HTTP 200 with body
  `ok: true` counts as sent; a parsed rejection is a definite
  failure retried with backoff up to the attempt cap (then
  operator-visible as exhausted), while timeouts, network
  errors, HTTP 5xx and stale claims are `unknown` — possibly
  delivered, never auto-resent, and kept in the operator
  alert list until a human resolves them. Only the operator
  resolves an unknown alert (`confirmed_sent` or
  `approved_resend`, reviewed, with reason and
  `recovery_request_id`); each resend approval persists a
  one-send budget before any claim (attempts pinned to cap-1),
  consumed by the next claim whatever the outcome, so a
  failure or timeout never auto-retries and every further send
  needs a fresh unknown plus a fresh approval. An approved
  resend is exempt from the 7-day accumulated-send expiry
  (fresh operator intent; still under the per-run cap). The
  resolution transition and its audit entry are atomic, and
  replay identity is exact (delivery + recovery generation +
  actor + reason + resolution). Audit rows for resolutions
  currently carry `action='requeue'` with
  `previous_status='alert_unknown'` (0029 enum workaround;
  normalization tracked under issue #33).
  Historical backlog rows
  (`historical_backlog_not_replayed`, `replay_eligible = 0`) are
  terminal history and never alert.
- Recovery from `dead` is `POST /api/deliveries/:id/requeue`,
  human-operator only (never an MCP agent tool). It requires
  `reviewed: true`, a recorded reason and a
  `recovery_request_id`; the request id is a global idempotency
  key, so replaying the same reviewed request returns the same
  requeue instead of starting another generation, and reusing
  the key for a different delivery, actor or reason is a `409`. A requeue resets the
  attempt budget, increments `recovery_generation`, clears the
  old fence (the next claim mints a fresh one) and writes a
  `delivery_recovery_audit` entry in the same batch. Task
  deliveries whose authorization is still lost and historical
  backlog rows cannot be requeued.
- Execution-unknown outcomes are stored server-side
  (`execution_unknown`): runner `execution_unknown` failures,
  delivered-unconfirmed recoveries and expired runner-owned
  leases set it, and only verified ACK evidence clears it. A
  requeue preserves the flag, and the runner treats a
  server-marked unknown delivery exactly like a local intent
  without evidence: reconcile first, re-execute only under the
  idempotency-guarantee path within the persisted budget. A
  reviewed requeue therefore never turns unknown work into a
  fresh execution, even on a different runner machine.
- The adapter `isIdempotent` declaration is a contract, not a
  proof: it asserts the downstream system dedupes by the
  delivery `idempotency_key` the runner passes to `invoke()`.
  Task deliveries do not rely on the declaration (the server's
  side-effect/retry rule governs), the default is `false`, and
  re-execution is capped at one budgeted retry under the same
  key, so a wrong declaration can duplicate at most one
  downstream effect per delivery.
- Rows that predate migration 0028 are marked
  `replay_eligible = 0` and terminal
  (`historical_backlog_not_replayed`): enabling the dispatcher
  never bulk-replays the accumulated backlog. `/sync` polling
  already delivered that content.
- `dispatcher_enabled` stays `0` until this lands, is reviewed,
  and a separate activation decision is made.

## Transports and runners

The default transport is polling: runners claim rows through
`POST /api/deliveries/claim` (or the MCP `claim_deliveries` tool).
`src/dispatch.ts` defines a transport interface so a Durable
Objects WebSocket push transport can replace polling without
changing claim, ack or retry semantics; the transport payload
carries the attempt fence, and transport acceptance alone never
ACKs. `client/runner.mjs` is the provider-independent runner:
poll, invoke, heartbeat, ACK-with-evidence, and task claim/receipt
helpers, with a local dedupe store that persists execution
evidence before the ACK. The wake signal that eventually triggers
a runner carries no public metadata (issue #26): detection and
execution stay separate, and only the authenticated turn claims
and ACKs.

## Duplicate-execution prevention (issue #30)

Parallel automated executions raced twice on 2026-12-13: two
executions created duplicate follow-up issues for the same
review condition (#30 canonical, #31 closed as its duplicate),
and two executions pushed the same PR #28 safety fix in parallel
(two historical heads). Both races are treated as safety
evidence, and the prevention rule is part of the activation
checklist:

- **One work key per unit of work.** Derive it deterministically
  (`workKeyFor(scope, slug)`, e.g.
  `office:issue-30:deadletter-recovery`) and carry it in the PR
  or issue title as `[work:<key>]`. The claim branch is equally
  deterministic (`agent-02/<slug>`).
- **Search before creating.** Before opening an issue, branch or
  PR, search open issues/PRs for the work key and the claim
  branch (`existingWorkClaim`). An existing open claim is the
  single owner: reuse it, review it, or stand down — never
  create a second one. A closed duplicate never outranks the
  open canonical item.
- **First claim wins.** Creating the deterministic branch is the
  claim. If branch creation finds the branch already exists,
  check its head and open PR and treat that execution as the
  owner; do not push a competing fix.
- **Same key, same idempotency.** Deliveries dedupe on the
  server `idempotency_key` and the attempt fence; recovery
  actions dedupe on `recovery_request_id`; alerts dedupe on
  (delivery, recovery generation). Duplicate executions must
  converge on the existing record, not fork new state.
- **Safety checklist before any GitHub write:** work key
  derived, open issues/PRs searched, claim branch checked,
  target head re-read immediately before the write, and the
  write batched (one push, at most one comment) so approval
  cards stay minimal.

## Assignment criteria and watchdog roles

The criteria and role records live on GitHub and are not restated
here: dispatcher assignment criteria and the agent-02 inventory are
recorded on issue #16, permission evidence on issue #7, and the
ops-watchdog role profile on issue #11. `selectAssignee` in
`src/dispatch.ts` implements the #16 ordering (hard filters, then
evaluation, reliability, cost, load) for already-authorized work.
Failure detection itself (lease expiry, reclaim, backoff,
dead-lettering, authorization-loss checks) runs server-side in the
dispatcher, so no single provider account is load-bearing for core
operations.

## Coding Agent capability interface (issue #19)

"Coding Agent" is a capability category, not a product. Codex,
Antigravity and Claude Code are replaceable adapter examples; a
general agent qualifies for coding work only through verified
capabilities in the #16 registry. Provider names, settings,
authentication and runtime details stay inside adapters. The
dispatcher and the assignment policy talk to this common interface:

```ts
interface CodingAgentAdapter {
  /** Stable adapter id; provider branding never reaches policy. */
  id: string;
  /** Verified capabilities this adapter may claim, e.g. "coding-agent". */
  capabilities(): string[];
  /** Model and reasoning-effort options, when the provider supports
   *  choosing them. Absent means unsupported, never assumed. */
  modelOptions?(): { models: string[]; efforts: string[] };
  /** Quota pool observation. Unobservable fields stay unknown. */
  quota(): { pool: string; remaining?: number; resetsAt?: string };
  dispatch(task: TaskManifest): Promise<{ runId: string }>;
  status(runId: string): Promise<"running" | "done" | "failed" | "held">;
  cancel?(runId: string): Promise<void>;
  checkpoint?(runId: string): Promise<Checkpoint>;
  result(runId: string): Promise<RunResult>;
}
```

Optional members (`modelOptions`, `cancel`, `checkpoint`) are
explicitly unsupported when absent; callers must not assume them.
Assignment stays free-first: pre-analysis, tests, docs and simple
fixes go to eligible free general agents, and only narrow hard
parts (difficult implementation, security, debugging) reach a
Coding Agent adapter, with a narrow manifest, failing tests and
acceptance criteria attached. When no adapter offers a required
capability, `selectAssignee` holds only the work beyond verified
capabilities and basic operations keep flowing; the
no-specialist hold test in `test/mentions.mjs` pins this behavior.
Quota management records estimated vs actual usage per account;
unverified numbers stay unknown, and the initial 25% emergency
reserve is a review-stage configuration value per quota pool, not
a fixed rule. Full policy, quota management and the L0
solo-vs-collaboration evaluation design are recorded on issue
#19.

## Mention resolution (issue #10)

`resolveMentions` returns `{ resolved, ambiguous, unresolved }`.
Canonical participant ids outrank aliases and display names, so an
alias can never shadow an id. A name shared by several participants
is ambiguous: it is recorded for nobody, dispatched to nobody, and
returned to the author as `mentionDiagnostics`. Structured
`mention_ids` (REST and MCP) are validated against room membership
and merged under the same rules. Historical `message_mentions` rows
are never rewritten.
