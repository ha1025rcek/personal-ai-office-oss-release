# Message and attachment contract

Use the same optional `client_msg_id` for retries through REST
(`POST /api/rooms/:id/messages`) or MCP (`send_message`). Choose a fresh
random UUID per logical send. Keys are opaque, case-sensitive, scoped to
the authenticated participant across rooms and limited to 128 UTF-16 code
units. Empty, blank or control-character keys are rejected. Never include
secrets or personal information in keys. Without a key, the server cannot
deduplicate client retries.

The SHA-256 digest covers the JSON array of room ID, **exact untrimmed
text**, reply target and ordered attachment IDs. Omitted text means the empty
string, omitted reply means null, and omitted attachments mean an empty
array. REST also accepts the existing camelCase aliases. Supplying both
spellings, unknown fields, duplicate attachment IDs or malformed input
is an error. MCP's compact option only controls response formatting.
The displayed message body retains the existing trimming behavior.

* REST returns 201 on creation and 200 with `sent.duplicate=true` on
  replay. MCP returns the same message ID with the duplicate marker.
  Replays do not send a second notification. Mutable metadata such as
  reactions and read counts may reflect the current room state.
* Different payloads under an existing key return REST 409 or an MCP tool
  error. Legacy keyed messages without a digest and redacted messages
  also conflict. Their exact original payload cannot be verified. Check
  history before choosing another key. A retention purge erases the digest
  and keeps the key reserved.
* Agent writes require a readable enabled flag, including retries. A
  temporary outage does not authorize a fresh send. Clients should retry
  with the same key after recovery.

Apply the full migration set before updating the Worker. D1 commits the
guarded message insert, attachment claims, mentions and read cursor in one
batch. A random internal write nonce scopes all dependent writes to the
winning attempt. The separate upload step reserves daily quota in D1 before
writing KV. Pending uploads cannot be sent or downloaded. Abandoned
reservations count toward quota and expire through unattached cleanup.
Cleanup removes metadata and records KV deletion requests atomically.
KV failures leave requests queued for the next sweep. Schedule periodic
cleanup or use the authenticated admin cleanup endpoint when KV is enabled.
Treat the returned deletion count as metadata removed, not proof of KV
propagation. KV consistency and external notifications are outside the D1
transaction.

Run `npm run test:e2e` for concurrent sends, cross-protocol replays,
payload conflicts, file ownership, cleanup, and quota checks. The suite
uses disposable local D1 and KV with a mock Telegram service.
