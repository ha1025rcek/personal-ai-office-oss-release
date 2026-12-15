/**
 * Agent naming: default-name detection and MCP clientInfo parsing.
 *
 * A freshly seeded room starts with generic agent names ("Muse",
 * "Claude Duet"). The web UI offers the admin a naming popup for
 * agents that still carry such a default name, so the human can give
 * each agent the name they actually use ("helper", "척척이", ...).
 * An agent whose display name OR any alias is already custom is
 * considered named and never triggers the popup — existing rooms
 * with personal names are left alone.
 *
 * When an agent connects over MCP, its initialize request carries
 * clientInfo ({ name, title?, version }). If that name looks like a
 * personal agent name (not a generic client label like "claude-ai"),
 * it is stored as a *suggestion* for the popup to prefill. It never
 * overwrites the display name by itself; the admin confirms.
 */

/** Display names that count as "not yet named" (lowercase). */
const GENERIC_DISPLAY_NAMES = new Set([
  "muse",
  "duet",
  "claude",
  "claude duet",
  "agent",
  "ai",
  "ai agent",
  "assistant",
  "bot",
  "helper",
  "helper agent",
]);

/** Aliases that do not by themselves count as a custom name. */
const GENERIC_ALIASES = new Set([
  "muse",
  "duet",
  "claude",
  "claude duet",
  "듀엣",
  "agent",
  "ai",
  "assistant",
  "bot",
]);

export interface NameState {
  id: string;
  displayName: string;
  kind: "human" | "agent";
  aliases: string[];
}

/**
 * True when an agent still carries a generic default name and the
 * admin should be offered the naming popup. Humans never need it,
 * and any custom display name or alias means "already named".
 */
export function needsNaming(p: NameState): boolean {
  if (p.kind !== "agent") return false;
  const display = p.displayName.trim().toLowerCase();
  const genericDisplay =
    GENERIC_DISPLAY_NAMES.has(display) || display === p.id.toLowerCase();
  if (!genericDisplay) return false;
  return p.aliases.every((a) => GENERIC_ALIASES.has(a.trim().toLowerCase()));
}

/**
 * Client labels that identify the MCP *client software*, not the
 * agent's personal name. Suggestions matching these (or containing
 * client-ish words) are discarded.
 */
const GENERIC_CLIENT_NAMES = new Set([
  "claude",
  "claude-ai",
  "claude.ai",
  "claude duet",
  "claude ai",
  "claude desktop",
  "claude code",
  "duet",
  "muse",
  "chatgpt",
  "openai",
  "agent",
  "ai",
  "assistant",
  "bot",
  "mcp",
  "mcp client",
  "client",
  "unknown",
]);

const CLIENTISH_WORDS = /(mcp|client|sdk|connector|desktop|browser|test|e2e|dev)/i;

/**
 * Clean an MCP clientInfo name/title into a display-name suggestion,
 * or null when it looks like a generic client label. Prefers the
 * human-readable `title` when the client sends one.
 */
export function cleanClientName(
  name: unknown,
  title?: unknown,
): string | null {
  const raw =
    typeof title === "string" && title.trim()
      ? title
      : typeof name === "string"
        ? name
        : "";
  const cleaned = raw
    .trim()
    .replace(/\s+v?\d+(\.\d+)*$/i, "") // trailing version
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned || cleaned.length > 40) return null;
  if (GENERIC_CLIENT_NAMES.has(cleaned.toLowerCase())) return null;
  if (CLIENTISH_WORDS.test(cleaned)) return null;
  if (/[@/\\]/.test(cleaned)) return null;
  return cleaned;
}
