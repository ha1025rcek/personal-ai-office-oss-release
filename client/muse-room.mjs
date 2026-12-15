#!/usr/bin/env node
/**
 * muse-room: tiny CLI for participating in a duet-room over REST.
 *
 * Built for Muse (Meta's personal agent), which runs on its own
 * computer and can call plain HTTP, but works for any participant with a
 * token — including the human.
 *
 * Configuration (environment):
 *   DUET_ROOM_URL    base URL, e.g. https://duet-room.<you>.workers.dev
 *                    (default http://localhost:8787 for local dev)
 *   DUET_ROOM_TOKEN  your participant token (required)
 *
 * Usage:
 *   muse-room task list|get|claim|renew|complete  (JSON via stdin except list)
 *   muse-room rooms
 *   muse-room status [room]
 *   muse-room read [room] [--since <cursor>] [--limit <n>]
 *   muse-room send [room] <text...>
 *
 * `read` prints messages and, on the last line, `cursor: <n>` — store that
 * number and pass it back with --since to read only what's new.
 *
 * Examples:
 *   export DUET_ROOM_URL=https://duet-room.example.workers.dev
 *   export DUET_ROOM_TOKEN=dr_...
 *   ./client/muse-room.mjs rooms
 *   ./client/muse-room.mjs send lobby "Morning! Anything new?"
 *   ./client/muse-room.mjs read lobby --since 42
 */

const BASE = (process.env.DUET_ROOM_URL ?? "http://localhost:8787").replace(
  /\/$/,
  "",
);
const TOKEN = process.env.DUET_ROOM_TOKEN;

if (!TOKEN) {
  console.error("Set DUET_ROOM_TOKEN to your participant token.");
  process.exit(2);
}

async function api(path, options = {}) {
  const res = await fetch(`${BASE}${path}`, {
    ...options,
    redirect: "error",
    signal: AbortSignal.timeout(30000),
    headers: {
      authorization: `Bearer ${TOKEN}`,
      "content-type": "application/json",
      ...options.headers,
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`${res.status} ${data.error ?? res.statusText}`);
  }
  return data;
}

function formatMessage(m) {
  // [id] author: body — compact enough for an agent to skim, readable for
  // a human in a terminal. Attachments are listed with their download
  // path (fetch with the bearer token).
  const atts = (m.attachments ?? [])
    .map((a) => `📎 ${a.name} (${a.contentType}, ${a.size}B, GET ${a.url})`)
    .join(" ");
  return `[${m.id}] ${m.authorName} (${m.authorId}): ${m.body}${atts ? ` ${atts}` : ""}`;
}

const [command, ...args] = process.argv.slice(2);

try {
  if (command === "task") {
    const origin = new URL(BASE);
    if (origin.origin !== BASE || (origin.protocol !== "https:" &&
        !(origin.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(origin.hostname)))) {
      throw new Error("Expected an HTTPS origin or local test Worker.");
    }
    const [action] = args;
    if (args.length !== 1 || !["list", "get", "claim", "renew", "complete"].includes(action)) {
      throw new Error("Expected task list|get|claim|renew|complete.");
    }
    let path = "/api/tasks";
    let options;
    if (action !== "list") {
      // Never put claim IDs, receipts or credentials in process arguments.
      let input;
      try {
        const { readFileSync } = await import("node:fs");
        input = JSON.parse(readFileSync(0, "utf8"));
      } catch {
        throw new Error("Expected task JSON on stdin.");
      }
      const { task_id, ...body } = input ?? {};
      if (typeof task_id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(task_id) ||
          !Number.isSafeInteger(body.task_revision) || body.task_revision < 1) {
        throw new Error("Expected task_id and positive task_revision.");
      }
      path += "/" + task_id;
      if (action === "get") path += "?task_revision=" + body.task_revision;
      else {
        path += "/" + action;
        options = { method: "POST", body: JSON.stringify(body) };
      }
    }
    const result = await api(path, options);
    if (action === "list" ? !Array.isArray(result.tasks) : !result.task?.taskId) {
      throw new Error("Unexpected Task API response.");
    }
    console.log(JSON.stringify(result));
  } else if (command === "rooms") {
    const { rooms } = await api("/api/rooms");
    for (const r of rooms) {
      console.log(
        `${r.id}\t${r.name}\t${r.messageCount} messages\tlast: ${r.lastActivityAt ?? "never"}`,
      );
    }
  } else if (command === "status") {
    const room = args[0] ?? "lobby";
    const s = await api(`/api/rooms/${encodeURIComponent(room)}/status`);
    console.log(`${s.room.name} (${s.room.id}) — ${s.messageCount} messages`);
    for (const p of s.participants) {
      console.log(
        `  ${p.displayName} (${p.id}, ${p.kind}) last spoke: ${p.lastMessageAt ?? "never"}`,
      );
    }
  } else if (command === "read") {
    const room = args.find((a) => !a.startsWith("--")) ?? "lobby";
    const since = valueAfter(args, "--since") ?? "0";
    const limit = valueAfter(args, "--limit") ?? "50";
    const { messages, nextCursor } = await api(
      `/api/rooms/${encodeURIComponent(room)}/messages?since=${since}&limit=${limit}`,
    );
    for (const m of messages) console.log(formatMessage(m));
    if (!messages.length) console.log("(no new messages)");
    console.log(`cursor: ${nextCursor}`);
  } else if (command === "send") {
    // send [room] <text...>: if the first arg matches a known room shape
    // and more args follow, treat it as the room; otherwise default lobby.
    let room = "lobby";
    let words = args;
    if (args.length > 1 && /^[a-z0-9][a-z0-9-_]*$/i.test(args[0])) {
      room = args[0];
      words = args.slice(1);
    }
    const text = words.join(" ").trim();
    if (!text) throw new Error("Nothing to send.");
    const { sent } = await api(
      `/api/rooms/${encodeURIComponent(room)}/messages`,
      { method: "POST", body: JSON.stringify({ text }) },
    );
    console.log(formatMessage(sent));
  } else {
    console.error(
      "Usage: muse-room task list|get|claim|renew|complete | rooms | status [room] | read [room] [--since N] | send [room] <text...>",
    );
    process.exit(2);
  }
} catch (err) {
  console.error(`muse-room: ${err.message}`);
  process.exit(1);
}

function valueAfter(args, flag) {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}
