import { drainFileDeletes } from "./files.js";
import { RoomError } from "./errors.js";
import type { Env, Participant } from "./types.js";

/** Explicit per-room retention. Keep message ids as reply/cursor anchors.
 * Each batch removes sensitive content and enqueues KV keys in one commit.
 * Repeating after a timeout drains the same keys even if no messages remain. */
export async function purgeHistory(env: Env, actor: Participant, input: Record<string, unknown>) {
  const { room_id, before, confirm } = input;
  if (actor.kind !== "human" || !actor.isAdmin) throw new RoomError("Human admin required.", 403);
  if (typeof room_id !== "string" || !room_id || typeof before !== "string"
    || !Number.isFinite(Date.parse(before)) || new Date(before).toISOString() !== before
    || Date.parse(before) > Date.now() || confirm !== "PURGE:" + room_id) {
    throw new RoomError("Specify room_id, past UTC ISO before and confirm PURGE:<room_id>.");
  }
  const cutoff = before.slice(0,19).replace("T"," ");
  const target = `SELECT id FROM messages WHERE room_id = ? AND created_at < ?
    AND redacted_at IS NULL AND EXISTS (
      SELECT 1 FROM room_members WHERE room_id = ? AND participant_id = ?
    ) ORDER BY id LIMIT 50`;
  const query = (sql: string) => env.DB.prepare(sql).bind(room_id, cutoff, room_id, actor.id);
  const results = await env.DB.batch([
    query(`INSERT OR IGNORE INTO pending_file_deletes(id)
      SELECT id FROM attachments WHERE message_id IN (${target})`),
    ...["attachments","reactions","message_mentions"].map(table =>
      query(`DELETE FROM ${table} WHERE message_id IN (${target})`)),
    query(`UPDATE rooms SET pinned_message_id = NULL WHERE pinned_message_id IN (${target})`),
    query(`UPDATE messages SET body = '[deleted]', reply_to = NULL, client_msg_hash = NULL,
      redacted_at = datetime('now') WHERE id IN (${target})`),
  ]);
  await drainFileDeletes(env);
  const pending = await env.DB.prepare("SELECT COUNT(*) AS n FROM pending_file_deletes").first<number>("n");
  return { redacted: results.at(-1)!.meta.changes, pending_files: pending };
}
