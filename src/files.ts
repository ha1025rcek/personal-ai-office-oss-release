/**
 * File attachments: bytes in Workers KV (binding FILES), metadata rows
 * in D1 (attachments table). Upload first, then reference the returned
 * id as attachment_ids when sending a message.
 *
 * Safety model: extension allowlist with a canonical content type per
 * extension (the client-supplied type is never trusted). Executables,
 * scripts, HTML, and SVG are rejected outright — SVG can carry script,
 * and user HTML is never served inline. Downloads require auth and
 * room membership; tokens never appear in file URLs.
 */

import { requireAgentWritesEnabled } from "./tasks.js";
import { requireMembership, RoomError } from "./rooms.js";
import type { Attachment, Env, Participant } from "./types.js";

export const MAX_FILE_BYTES = 10 * 1024 * 1024; // 10MB
export const MAX_ATTACHMENTS_PER_MESSAGE = 4;

/** Daily upload caps per participant (env-overridable, see types.ts). */
export const DEFAULT_UPLOAD_DAILY_LIMIT_COUNT = 100;
export const DEFAULT_UPLOAD_DAILY_LIMIT_BYTES = 200 * 1024 * 1024;
/** Hours an unattached upload survives before cleanup (env-overridable). */
export const DEFAULT_UNATTACHED_TTL_HOURS = 24;

function positiveInt(raw: string | undefined, fallback: number): number {
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

export function uploadLimits(env: Env): { count: number; bytes: number } {
  return {
    count: positiveInt(
      env.UPLOAD_DAILY_LIMIT_COUNT,
      DEFAULT_UPLOAD_DAILY_LIMIT_COUNT,
    ),
    bytes: positiveInt(
      env.UPLOAD_DAILY_LIMIT_BYTES,
      DEFAULT_UPLOAD_DAILY_LIMIT_BYTES,
    ),
  };
}

export function unattachedTtlHours(env: Env): number {
  return positiveInt(
    env.UNATTACHED_FILE_TTL_HOURS,
    DEFAULT_UNATTACHED_TTL_HOURS,
  );
}

/** Allowed extension -> canonical content type served back. */
const ALLOWED_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  pdf: "application/pdf",
  txt: "text/plain; charset=utf-8",
  md: "text/markdown; charset=utf-8",
  csv: "text/csv; charset=utf-8",
  json: "application/json",
  zip: "application/zip",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  mp4: "video/mp4",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

/** Types safe to show inline in the browser; everything else downloads. */
const INLINE_PREFIXES = ["image/", "application/pdf", "text/"];

export function isInlineType(contentType: string): boolean {
  return INLINE_PREFIXES.some((prefix) => contentType.startsWith(prefix));
}

function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

/** Strip path separators/control chars, cap length, keep the extension. */
export function sanitizeFilename(raw: string): string {
  const base = raw.split(/[\\/]/).pop() ?? "";
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f"]/g, "")
    .trim()
    .replace(/^\.+/, "");
  const name = cleaned || "file";
  if (name.length <= 120) return name;
  const ext = extensionOf(name);
  const stem = name.slice(0, 120 - (ext ? ext.length + 1 : 0));
  return ext ? `${stem}.${ext}` : stem;
}

function requireFiles(env: Env): KVNamespace {
  if (!env.FILES) {
    throw new RoomError(
      "파일 저장소(KV)가 아직 연결되지 않았어요. 관리자에게 알려주세요.",
      503,
    );
  }
  return env.FILES;
}

interface AttachmentRow {
  id: string;
  room_id: string;
  uploader_id: string;
  message_id: number | null;
  name: string;
  content_type: string;
  size: number;
  created_at: string;
}

export function attachmentFromRow(row: {
  id: string;
  name: string;
  content_type: string;
  size: number;
}): Attachment {
  return {
    id: row.id,
    name: row.name,
    contentType: row.content_type,
    size: row.size,
    url: `/api/files/${row.id}`,
  };
}

/**
 * Store one uploaded file (multipart field "file") for a room member.
 * The file is unattached until a message references its id.
 */
export async function uploadFile(
  env: Env,
  participant: Participant,
  roomId: string,
  file: File,
): Promise<Attachment> {
  await requireMembership(env, participant, roomId);
  await requireAgentWritesEnabled(env, participant);
  const kv = requireFiles(env);

  const name = sanitizeFilename(file.name || "file");
  const ext = extensionOf(name);
  const contentType = Object.hasOwn(ALLOWED_TYPES, ext) ? ALLOWED_TYPES[ext] : undefined;
  if (!contentType) {
    throw new RoomError(
      `'.${ext || "?"}' 파일은 올릴 수 없어요. 이미지(png/jpg/gif/webp), ` +
        "pdf, txt/md/csv/json, zip, mp3/wav/mp4, docx/xlsx/pptx만 가능해요. " +
        "(실행 파일·스크립트·html·svg는 보안상 막혀 있어요.)",
      415,
    );
  }
  if (file.size === 0) {
    throw new RoomError("빈 파일은 올릴 수 없어요.", 400);
  }
  if (file.size > MAX_FILE_BYTES) {
    throw new RoomError(
      `파일이 너무 커요. 최대 10MB까지 올릴 수 있어요. (지금 ${(file.size / 1024 / 1024).toFixed(1)}MB)`,
      413,
    );
  }

  // Reserve quota before writing KV. Pending rows are neither readable
  // nor attachable and expire through the same durable cleanup as orphans.
  // A crashed upload therefore cannot leave an untracked KV object.
  const limits = uploadLimits(env);
  const id = crypto.randomUUID();
  const agent = participant.kind === "agent";
  const reserved = await env.DB.prepare(
    `INSERT INTO attachments
       (id, room_id, uploader_id, name, content_type, size, upload_state)
     SELECT ?, ?, ?, ?, ?, ?, 'pending'
     WHERE EXISTS (
       SELECT 1 FROM room_members m JOIN participants p ON p.id = m.participant_id
       WHERE m.room_id = ? AND p.id = ? AND p.deleted_at IS NULL)
     AND (? = 0 OR EXISTS (
       SELECT 1 FROM system_flags WHERE key = 'agent_writes_enabled' AND value = '1'))
     AND (SELECT count(*) < ? AND COALESCE(sum(size), 0) + ? <= ?
            FROM attachments WHERE uploader_id = ?
             AND created_at >= datetime('now', 'start of day'))
     RETURNING id`,
  ).bind(id, roomId, participant.id, name, contentType, file.size,
    roomId, participant.id, Number(agent), limits.count, file.size, limits.bytes, participant.id)
    .first();
  if (!reserved) {
    await requireAgentWritesEnabled(env, participant);
    throw new RoomError("오늘 업로드 한도에 닿았어요.", 429);
  }
  await kv.put(id, await file.arrayBuffer());
  const ready = await env.DB.prepare(
    `UPDATE attachments SET upload_state = 'ready'
       WHERE id = ? AND upload_state = 'pending'
       AND (? = 0 OR EXISTS (
         SELECT 1 FROM system_flags WHERE key = 'agent_writes_enabled' AND value = '1'))
       RETURNING id`,
  ).bind(id, Number(agent)).first();
  if (!ready) throw new RoomError("Upload interrupted.", 503);
  await cleanupUnattachedFiles(env).catch(() => {});
  return { id, name, contentType, size: file.size, url: `/api/files/${id}` };
}

/**
 * Serve a file's bytes to a member of the file's room. Auth is the
 * caller's bearer token (checked before this runs); the URL itself
 * carries no secret.
 */
export async function downloadFile(
  env: Env,
  participant: Participant,
  fileId: string,
): Promise<Response> {
  const row = await env.DB.prepare(
    `SELECT id, room_id, uploader_id, message_id, name, content_type, size, created_at
       FROM attachments WHERE id = ? AND upload_state = 'ready'`,
  )
    .bind(fileId)
    .first<AttachmentRow>();
  if (!row) throw new RoomError("파일을 찾을 수 없어요.", 404);
  // Membership in the file's room is the ACL (404-style, no leak).
  await requireMembership(env, participant, row.room_id);
  const kv = requireFiles(env);

  const bytes = await kv.get(row.id, "arrayBuffer");
  if (!bytes) throw new RoomError("파일 내용을 찾을 수 없어요.", 404);

  const disposition = isInlineType(row.content_type) ? "inline" : "attachment";
  const encodedName = encodeURIComponent(row.name);
  return new Response(bytes, {
    headers: {
      "content-type": row.content_type,
      "content-length": String(row.size),
      "content-disposition":
        `${disposition}; filename*=UTF-8''${encodedName}`,
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
    },
  });
}

/**
 * Delete unattached uploads older than the TTL (default 24h): files
 * that were uploaded but never sent with a message. Removes both the
 * KV bytes and the metadata row. Attached files are never touched.
 * Runs opportunistically on upload, from the hourly scheduled
 * trigger, and via the admin cleanup endpoint. Returns how many
 * files were removed (one bounded batch per call).
 */
export async function cleanupUnattachedFiles(
  env: Env,
  batchLimit = 50,
): Promise<{ deleted: number }> {
  const kv = env.FILES;
  if (!kv) return { deleted: 0 };
  const ttl = unattachedTtlHours(env);
  // Mark, enqueue and remove metadata in a single transaction. A send
  // either claims a ready file first, or fails without writing a message.
  const [marked] = await env.DB.batch([
    env.DB.prepare(
      `UPDATE attachments SET upload_state = 'deleting' WHERE id IN (
        SELECT id FROM attachments WHERE message_id IS NULL
          AND created_at < datetime('now', ?) ORDER BY created_at LIMIT ?)`,
    ).bind(`-${ttl} hours`, batchLimit),
    env.DB.prepare(
      `INSERT OR IGNORE INTO pending_file_deletes(id)
         SELECT id FROM attachments WHERE upload_state = 'deleting' AND message_id IS NULL`,
    ),
    env.DB.prepare(
      "DELETE FROM attachments WHERE upload_state = 'deleting' AND message_id IS NULL",
    ),
  ]);
  await drainFileDeletes(env);
  return { deleted: marked.meta.changes };
}

/** Retain a durable deletion request until KV acknowledges it. A retry
 * after a partial failure is safe because attachment IDs are never reused. */
export async function drainFileDeletes(env: Env): Promise<void> {
  const kv = env.FILES;
  if (!kv) return;
  const { results } = await env.DB.prepare(
    "SELECT id FROM pending_file_deletes ORDER BY rowid LIMIT 50",
  ).all<{ id: string }>();
  const deleted: string[] = [];
  for (const { id } of results) {
    try {
      await kv.delete(id);
      deleted.push(id);
    } catch {
      // Leave it queued for the next scheduled or manually triggered sweep.
    }
  }
  if (deleted.length) {
    await env.DB.prepare(
      "DELETE FROM pending_file_deletes WHERE id IN (SELECT value FROM json_each(?))",
    ).bind(JSON.stringify(deleted)).run();
  }
}
