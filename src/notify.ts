/**
 * Optional Telegram notification when a watched participant is
 * @mentioned. Some agents (e.g. Claude Duet) cannot be woken by an
 * outside message, so instead the room pings the human on Telegram
 * and they nudge the agent in its app.
 *
 * Which participants trigger the ping is configuration, not code:
 *   MENTION_NOTIFY_PARTICIPANT_IDS  comma-separated participant ids,
 *                                   e.g. "duet" or "duet,muse".
 *                                   Defaults to "duet" (the original
 *                                   behavior); set to "" to disable.
 * The name in the alert text is the participant's current mention
 * name from the database, so renames are reflected automatically.
 *
 * Configured with two Worker secrets (never hardcode them):
 *   TELEGRAM_BOT_TOKEN  BotFather bot token
 *   TELEGRAM_CHAT_ID    chat the bot should message
 * TELEGRAM_API_BASE may override the Bot API origin (self-hosted Bot
 * API server, or a mock in tests); it defaults to https://api.telegram.org.
 *
 * When the secrets are unset this is a graceful no-op, and a failed
 * Telegram call never fails the message send: notification runs in the
 * background via ctx.waitUntil and swallows its own errors.
 */

import { mentionNameFor, parseAliases } from "./mentions.js";
import type { Env, Message } from "./types.js";

const DEFAULT_NOTIFY_IDS = ["duet"];
const PREVIEW_CHARS = 200;
const DEFAULT_NOTIFY_MIN_INTERVAL_SECONDS = 60;

let loggedUnconfigured = false;

/** Participant ids whose @mentions ping Telegram (see header). */
export function mentionNotifyIds(env: Env): string[] {
  const raw = env.MENTION_NOTIFY_PARTICIPANT_IDS;
  if (raw === undefined) return DEFAULT_NOTIFY_IDS;
  return raw
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
}

function preview(body: string): string {
  const chars = [...body];
  if (chars.length <= PREVIEW_CHARS) return body;
  return chars.slice(0, PREVIEW_CHARS).join("") + "…";
}

/** Current @mention name for a participant id, falling back to the id. */
async function mentionName(env: Env, participantId: string): Promise<string> {
  try {
    const row = await env.DB.prepare(
      `SELECT display_name, aliases FROM participants WHERE id = ?`,
    )
      .bind(participantId)
      .first<{ display_name: string; aliases: string }>();
    if (row) {
      return mentionNameFor({
        id: participantId,
        displayName: row.display_name,
        aliases: parseAliases(row.aliases),
      });
    }
  } catch {
    // A failed lookup must not lose the alert; the id still reads fine.
  }
  return participantId;
}

async function sendTelegram(
  env: Env,
  message: Message,
  mentionedId: string,
): Promise<void> {
  const token = env.TELEGRAM_BOT_TOKEN;
  const chatId = env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) {
    if (!loggedUnconfigured) {
      loggedUnconfigured = true;
      console.log(
        "duet-room: Telegram mention notification skipped " +
          "(TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID secrets not set).",
      );
    }
    return;
  }

  // Throttle: at most one alert per watched participant per interval
  // (MENTION_NOTIFY_MIN_INTERVAL_SECONDS, default 60, 0 disables),
  // counted from stored mentions so it holds across isolates. A burst
  // of @mentions becomes one ping, not a flood.
  const minInterval = (() => {
    const raw = env.MENTION_NOTIFY_MIN_INTERVAL_SECONDS;
    if (raw === undefined) return DEFAULT_NOTIFY_MIN_INTERVAL_SECONDS;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0
      ? Math.floor(n)
      : DEFAULT_NOTIFY_MIN_INTERVAL_SECONDS;
  })();
  if (minInterval > 0) {
    try {
      const row = await env.DB.prepare(
        `SELECT COUNT(*) AS n
           FROM message_mentions mm
           JOIN messages msg ON msg.id = mm.message_id
          WHERE mm.participant_id = ?
            AND msg.room_id = ?
            AND msg.id < ?
            AND msg.author_id != ?
            AND msg.created_at > datetime('now', ? || ' seconds')`,
      )
        .bind(mentionedId, message.roomId, message.id, mentionedId, `-${minInterval}`)
        .first<{ n: number }>();
      if ((row?.n ?? 0) > 0) return;
    } catch {
      // A failed throttle check must not lose the alert.
    }
  }

  const base = (env.TELEGRAM_API_BASE ?? "https://api.telegram.org").replace(
    /\/+$/,
    "",
  );
  const name = await mentionName(env, mentionedId);
  const text =
    `🔔 듀엣방 @${name} 멘션 (#${message.id})\n` +
    `${message.authorName}: ${preview(message.body)}\n\n` +
    `메인 채팅에서 "듀엣방 확인하고 답장해줘"`;

  try {
    const res = await fetch(`${base}/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text }),
    });
    if (!res.ok) {
      // Status only: the request URL contains the bot token, so never
      // log the URL or the raw error object.
      console.error(
        `duet-room: Telegram sendMessage failed with status ${res.status}.`,
      );
    }
  } catch {
    console.error("duet-room: Telegram sendMessage request failed.");
  }
}

/**
 * If `message` @mentions a watched participant (and someone else wrote
 * it), notify on Telegram in the background, once per watched mention.
 * Detection uses the stored mentions on the message, so every alias
 * of the participant triggers consistently.
 */
export function notifyMention(
  env: Env,
  ctx: ExecutionContext | undefined,
  message: Message,
): void {
  const watched = mentionNotifyIds(env).filter(
    (id) => id !== message.authorId && message.mentions.includes(id),
  );
  for (const id of watched) {
    const task = sendTelegram(env, message, id);
    if (ctx) {
      ctx.waitUntil(task);
    } else {
      // No execution context (tests): still never surface a rejection.
      void task.catch(() => {});
    }
  }
}

/** @deprecated Renamed to notifyMention; kept for older imports. */
export const notifyDuetMention = notifyMention;

interface DeadLetterAlertRow {
  id: number;
  delivery_id: number;
  recovery_generation: number;
  reason_code: string;
  attempts: number;
  notification_attempts: number;
}

const DEAD_LETTER_MAX_NOTIFICATION_ATTEMPTS = 3;
const DEAD_LETTER_SEND_TIMEOUT_MS = 10_000;
// Definite-failure backoff by completed attempt count.
const DEAD_LETTER_BACKOFF_SECONDS = [60, 300, 900];
// Accumulated-send policy (#33): alerts that accumulated while the
// dispatcher was off must not burst out at activation. A pending
// or failed alert older than this threshold expires into the
// operator-visible summary state (`failed` at the attempt cap with
// `expired_stale_accumulated`) instead of sending. The per-run cap
// of 20 sends still applies to fresh alerts. The sweep runs only
// after the dispatcher_enabled gate passes, so it is inert while
// the flag is 0; the first activated run expires the stale backlog
// and sends only fresh alerts.
// One exemption: an operator-approved resend
// (`operator_approved_resend_duplicate_possible:<request id>`)
// never expires under this sweep, however old the alert row is.
// The approval is fresh operator intent granting exactly one
// send (see resolveUnknownAlert in src/dispatch.ts), so it sends
// on the first activated pass, still under the per-run cap.
const DEAD_LETTER_STALE_SECONDS = 7 * 24 * 60 * 60;

/**
 * Send pending dead-letter alerts (#30) through the same Telegram
 * channel as mention alerts. The text carries minimal metadata
 * only: delivery id, reason code, attempt count, recovery
 * generation and the pending-alert count. Message bodies, task
 * payloads, recipient names and secrets never enter it. The
 * durable alert record remains the operator-visible source even
 * when Telegram is unconfigured or a send fails.
 *
 * Claim safety (#200 review): each send first claims the row
 * (pending/due-failed -> sending) and mints a claim fence; the
 * completion update must present that fence, so a superseded
 * sender can never overwrite a newer claim. Outcomes split
 * three ways:
 * - confirmed: HTTP 200 with body `ok: true` -> `sent`.
 * - definite failure: Telegram rejected the message (HTTP 4xx,
 *   or a parsed `ok: false` body) -> `failed` with backoff,
 *   retried up to the attempt cap, then operator-visible as
 *   exhausted.
 * - unknown: timeout, network error, HTTP 5xx, or an
 *   unparseable 200 body — the message may already be delivered,
 *   so the row becomes `unknown` and is never auto-resent. A
 *   `sending` row stale past the send timeout is likewise
 *   unknown, not reclaimable for resend. Unknown and exhausted
 *   rows stay in the operator alert list and pending count.
 *
 * External sends are gated by `dispatcher_enabled`: while the
 * flag is 0 (or unreadable) nothing leaves the Worker, alert
 * records still accumulate durably, and sends resume when the
 * dispatcher is activated. Deploying this code therefore never
 * opens the Telegram alert path on its own.
 */
export async function sendDeadLetterAlerts(
  env: Env,
): Promise<{ sent: number; failed: number; pending: number; expired: number }> {
  const pendingRow = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM delivery_alerts
      WHERE notification_status IN ('pending', 'sending', 'failed', 'unknown')`,
  ).first<{ n: number }>().catch(() => null);
  const pending = pendingRow?.n ?? 0;
  const token = env.TELEGRAM_BOT_TOKEN;
  const chatId = env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) return { sent: 0, failed: 0, pending, expired: 0 };
  // Fail closed: no external send unless the dispatcher flag is
  // explicitly on. Alert records stay pending and operator-visible.
  const flagRow = await env.DB.prepare(
    `SELECT value FROM system_flags WHERE key = 'dispatcher_enabled'`,
  ).first<{ value: string }>().catch(() => null);
  if (flagRow?.value !== "1") return { sent: 0, failed: 0, pending, expired: 0 };
  // Accumulated-send policy (#33): expire stale accumulated
  // alerts into the operator-visible summary state instead of
  // bursting them out at activation. One summary log line carries
  // the count; the rows themselves stay in the operator list.
  const expiredRun = await env.DB.prepare(
    `UPDATE delivery_alerts
        SET notification_status = 'failed',
            notification_attempts = ?,
            last_notification_error = 'expired_stale_accumulated',
            claim_fence = NULL, next_notification_at = NULL,
            updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
      WHERE notification_status IN ('pending', 'failed')
        AND COALESCE(last_notification_error, '') <> 'expired_stale_accumulated'
        AND COALESCE(last_notification_error, '') NOT LIKE
            'operator_approved_resend_duplicate_possible%'
        AND created_at <= strftime('%Y-%m-%dT%H:%M:%fZ','now','-' || ? || ' seconds')`,
  ).bind(DEAD_LETTER_MAX_NOTIFICATION_ATTEMPTS, DEAD_LETTER_STALE_SECONDS)
    .run().catch(() => null);
  const expired = expiredRun?.meta.changes ?? 0;
  if (expired > 0) {
    console.log(
      `duet-room: ${expired} stale dead-letter alert(s) expired ` +
      `without sending (accumulated-send policy, #33).`);
  }
  // A claim whose sender never recorded an outcome is unknown:
  // the send may have landed. Never auto-resend it.
  await env.DB.prepare(
    `UPDATE delivery_alerts
        SET notification_status = 'unknown',
            last_notification_error = 'send_outcome_unknown',
            claim_fence = NULL,
            updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
      WHERE notification_status = 'sending'
        AND updated_at <= strftime('%Y-%m-%dT%H:%M:%fZ','now','-300 seconds')`,
  ).run().catch(() => {});
  const { results } = await env.DB.prepare(
    `SELECT id, delivery_id, recovery_generation, reason_code, attempts,
            notification_attempts
       FROM delivery_alerts
      WHERE notification_attempts < ?
        AND (notification_status = 'pending'
          OR (notification_status = 'failed'
            AND (next_notification_at IS NULL
              OR next_notification_at <= strftime('%Y-%m-%dT%H:%M:%fZ','now'))))
      ORDER BY id LIMIT 20`,
  ).bind(DEAD_LETTER_MAX_NOTIFICATION_ATTEMPTS).all<DeadLetterAlertRow>();
  const base = (env.TELEGRAM_API_BASE ?? "https://api.telegram.org").replace(/\/+$/, "");
  let sent = 0;
  let failed = 0;
  for (const alert of results) {
    const claimed = await env.DB.prepare(
      `UPDATE delivery_alerts
          SET notification_status = 'sending',
              notification_attempts = notification_attempts + 1,
              claim_fence = lower(hex(randomblob(16))),
              updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
        WHERE id = ? AND notification_attempts < ?
          AND (notification_status = 'pending'
            OR (notification_status = 'failed'
              AND (next_notification_at IS NULL
                OR next_notification_at <= strftime('%Y-%m-%dT%H:%M:%fZ','now'))))
       RETURNING id, claim_fence, notification_attempts`,
    ).bind(alert.id, DEAD_LETTER_MAX_NOTIFICATION_ATTEMPTS)
      .first<{ id: number; claim_fence: string; notification_attempts: number }>();
    if (!claimed) continue;
    const fence = claimed.claim_fence;
    const text =
      `⚠️ Personal AI Office dead-letter\n` +
      `Delivery #${alert.delivery_id} · ${alert.reason_code} · attempts ${alert.attempts} · recovery generation ${alert.recovery_generation}\n` +
      `Pending dead-letter alerts: ${pending}`;
    let outcome: "sent" | "failed" | "unknown" = "unknown";
    let failure: string | null = null;
    try {
      const res = await fetch(`${base}/bot${token}/sendMessage`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, text }),
        signal: AbortSignal.timeout(DEAD_LETTER_SEND_TIMEOUT_MS),
      });
      if (res.status >= 500) {
        failure = "telegram_http_" + res.status;
      } else {
        const body = await res.json().catch(() => null) as
          { ok?: unknown; error_code?: unknown } | null;
        if (res.ok && body?.ok === true) {
          outcome = "sent";
        } else if (body && body.ok === false) {
          outcome = "failed";
          failure = "telegram_rejected_" +
            (typeof body.error_code === "number" ? body.error_code : res.status);
        } else if (!res.ok) {
          outcome = "failed";
          failure = "telegram_http_" + res.status;
        } else {
          failure = "telegram_unparseable_response";
        }
      }
    } catch {
      failure = "telegram_request_unknown";
    }
    if (outcome === "sent") {
      const done = await env.DB.prepare(
        `UPDATE delivery_alerts
            SET notification_status = 'sent', last_notification_error = NULL,
                claim_fence = NULL, next_notification_at = NULL,
                notified_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'),
                updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
          WHERE id = ? AND notification_status = 'sending' AND claim_fence = ?`,
      ).bind(alert.id, fence).run().catch(() => null);
      if (done && done.meta.changes > 0) sent++;
      else console.error(
        `duet-room: dead-letter alert ${alert.id} sent-completion ` +
        `matched 0 rows (superseded claim); newer claim untouched.`);
    } else if (outcome === "failed") {
      const backoff = DEAD_LETTER_BACKOFF_SECONDS[
        Math.min(claimed.notification_attempts - 1,
          DEAD_LETTER_BACKOFF_SECONDS.length - 1)];
      const done = await env.DB.prepare(
        `UPDATE delivery_alerts
            SET notification_status = 'failed', last_notification_error = ?,
                claim_fence = NULL,
                next_notification_at =
                  strftime('%Y-%m-%dT%H:%M:%fZ','now','+' || ? || ' seconds'),
                updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
          WHERE id = ? AND notification_status = 'sending' AND claim_fence = ?`,
      ).bind(failure, backoff, alert.id, fence).run().catch(() => null);
      if (done && done.meta.changes > 0) failed++;
      else console.error(
        `duet-room: dead-letter alert ${alert.id} failed-completion ` +
        `matched 0 rows (superseded claim); newer claim untouched.`);
    } else {
      const done = await env.DB.prepare(
        `UPDATE delivery_alerts
            SET notification_status = 'unknown', last_notification_error = ?,
                claim_fence = NULL,
                updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
          WHERE id = ? AND notification_status = 'sending' AND claim_fence = ?`,
      ).bind(failure ?? "send_outcome_unknown", alert.id, fence)
        .run().catch(() => null);
      if (done && done.meta.changes > 0) failed++;
      else console.error(
        `duet-room: dead-letter alert ${alert.id} unknown-completion ` +
        `matched 0 rows (superseded claim); newer claim untouched.`);
    }
  }
  return { sent, failed, pending, expired };
}

/** Schedule dead-letter alert sends in the background, like mentions. */
export function notifyDeadLetterAlerts(
  env: Env,
  ctx: ExecutionContext | undefined,
): void {
  const task = sendDeadLetterAlerts(env).catch(() => {});
  if (ctx) ctx.waitUntil(task);
  else void task;
}
