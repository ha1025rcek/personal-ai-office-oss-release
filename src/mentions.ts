/**
 * @mention parsing: "@척척이", "@듀엣", "@helper", "@주인님", "@duet".
 *
 * A participant can be mentioned by id, display name, or any of their
 * aliases (participants.aliases, a JSON array — the seeded trio gets
 * Korean aliases: user=주인님, duet=척척이/듀엣, muse=helper). Matching is
 * longest-name-first and case-insensitive for latin text, so
 * "@Claude Duet" resolves to duet and "@duetx" resolves to nobody.
 *
 * Korean particles may follow the name directly, the way people
 * actually type: "@척척이아 봐줘", "@주인님께", "@helper도". A following
 * Hangul syllable that is not a particle ("@듀엣방") does not match.
 * Unknown @names are ignored, and an @ glued to a word (an email
 * address) is not a mention.
 */

export interface MentionCandidate {
  id: string;
  displayName: string;
  aliases: string[];
}

/** Korean particles that may directly follow a mentioned name. */
const PARTICLES = [
  "께서", "에게", "한테", "이랑", "에서", "으로",
  "이", "가", "은", "는", "을", "를", "아", "야",
  "님", "도", "만", "의", "와", "과", "랑", "께", "로", "에",
];

/** Parse the participants.aliases JSON column defensively. */
export function parseAliases(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (v): v is string => typeof v === "string" && v.trim().length > 0,
    );
  } catch {
    return [];
  }
}

/**
 * The human-facing text inserted after "@" for this participant:
 * their first alias when they have one (@척척이), else their display
 * name when it is a single token, else their id. This is only an
 * insert label. Routing never trusts it: resolveMentions gives the
 * canonical id precedence over mutable names and refuses ambiguous
 * ones, and machine clients should send structured mention_ids.
 */
export function mentionNameFor(candidate: MentionCandidate): string {
  if (candidate.aliases.length) return candidate.aliases[0];
  if (/^[\p{L}\p{N}_-]+$/u.test(candidate.displayName)) {
    return candidate.displayName;
  }
  return candidate.id;
}

interface NameEntry {
  name: string;
  lower: string;
  participantId: string;
  /** True when this entry is the participant's canonical id. */
  canonical: boolean;
}

function nameEntries(candidates: MentionCandidate[]): NameEntry[] {
  const entries: NameEntry[] = [];
  for (const c of candidates) {
    const names = new Set([c.id, c.displayName, ...c.aliases]);
    for (const name of names) {
      if (name) {
        entries.push({
          name,
          lower: name.toLowerCase(),
          participantId: c.id,
          canonical: name === c.id,
        });
      }
    }
  }
  // Longest first so "@Claude Duet" beats "@Claude" and "@helper"
  // beats any shorter prefix.
  return entries.sort((a, b) => b.name.length - a.name.length);
}

/** One @token that matched names owned by more than one participant. */
export interface AmbiguousMention {
  /** The matched text after "@", as written. */
  token: string;
  /** Participants sharing that name. Never auto-picked between. */
  candidateIds: string[];
}

/**
 * Structured mention resolution (issue #10). Only `resolved` ids may
 * be recorded or dispatched. `ambiguous` and `unresolved` targets are
 * diagnostics for the author: they enqueue nothing and never fall
 * back to a first match or a provider-wide fan-out. A mention is a
 * notification, never task authorization.
 */
export interface MentionResolution {
  /** Canonical participant ids, deduped, in order of first appearance. */
  resolved: string[];
  ambiguous: AmbiguousMention[];
  /** @tokens that matched no room member. */
  unresolved: string[];
}

const WORD_CHAR = /[\p{L}\p{N}_-]/u;

/** True when a mention ending at `end` is properly terminated. */
function isTerminated(body: string, end: number): boolean {
  if (end >= body.length) return true;
  const next = body[end];
  if (!WORD_CHAR.test(next)) return true;
  // Korean particle directly after the name, itself terminated:
  // "@척척이아 봐줘", "@주인님께 전달".
  for (const particle of PARTICLES) {
    if (body.startsWith(particle, end)) {
      const after = end + particle.length;
      if (after >= body.length || !WORD_CHAR.test(body[after])) return true;
    }
  }
  return false;
}

/**
 * Resolve every @mention in `body` against `candidates` (the room's
 * members). The longest name wins at each position, exactly as
 * before. When the winning name belongs to several participants, a
 * canonical-id match outranks aliases and display names, so an alias
 * can never shadow another participant's id. Without a canonical
 * winner the token is ambiguous: it resolves to nobody.
 *
 * `structuredIds` are canonical ids supplied out of band (REST/MCP
 * `mention_ids`). They are validated against the same member list:
 * ids that are not current members land in `unresolved`, and valid
 * ones merge into `resolved` under the same rules. Text and
 * structured recipients are a union, never a task grant.
 */
export function resolveMentions(
  body: string,
  candidates: MentionCandidate[],
  structuredIds: string[] = [],
): MentionResolution {
  const resolved: string[] = [];
  const ambiguous: AmbiguousMention[] = [];
  const unresolved: string[] = [];
  const memberIds = new Set(candidates.map(c => c.id));
  const addResolved = (id: string) => {
    if (!resolved.includes(id)) resolved.push(id);
  };

  if (body.includes("@") && candidates.length) {
    const entries = nameEntries(candidates);
    const lowerBody = body.toLowerCase();
    for (let i = 0; i < body.length; i++) {
      if (body[i] !== "@") continue;
      // Not glued to a word/email: the char before @ must not be a word
      // char or an email-ish separator.
      if (i > 0 && /[\p{L}\p{N}._%+-]/u.test(body[i - 1])) continue;
      const start = i + 1;
      // All entries matching at this position with proper termination,
      // grouped by matched length so the longest name wins outright.
      let bestLength = 0;
      let winners: NameEntry[] = [];
      for (const entry of entries) {
        const end = start + entry.name.length;
        if (entry.name.length < bestLength) break; // sorted longest first
        if (lowerBody.slice(start, end) !== entry.lower) continue;
        if (!isTerminated(body, end)) continue;
        if (entry.name.length > bestLength) {
          bestLength = entry.name.length;
          winners = [entry];
        } else {
          winners.push(entry);
        }
      }
      if (winners.length) {
        const token = body.slice(start, start + bestLength);
        const canonical = winners.find(w => w.canonical);
        const owners = [...new Set(winners.map(w => w.participantId))];
        if (canonical) {
          addResolved(canonical.participantId);
        } else if (owners.length === 1) {
          addResolved(owners[0]);
        } else if (!ambiguous.some(a => a.token === token)) {
          ambiguous.push({ token, candidateIds: owners });
        }
        i = start + bestLength - 1; // continue scanning after this mention
        continue;
      }
      // No name matched: record the bare @token as unresolved so the
      // author learns it reached nobody, instead of guessing.
      let end = start;
      while (end < body.length && WORD_CHAR.test(body[end])) end++;
      if (end > start) {
        const token = body.slice(start, end);
        if (!unresolved.includes(token)) unresolved.push(token);
        i = end - 1;
      }
    }
  }

  for (const id of structuredIds) {
    if (memberIds.has(id)) addResolved(id);
    else if (!unresolved.includes(id)) unresolved.push(id);
  }
  return { resolved, ambiguous, unresolved };
}

/**
 * Participant ids mentioned in `body`, deduped, in order of first
 * appearance. Only `candidates` (the room's members) can be mentioned.
 * Ambiguous names resolve to nobody; use resolveMentions when the
 * caller needs the diagnostics.
 */
export function parseMentions(
  body: string,
  candidates: MentionCandidate[],
): string[] {
  return resolveMentions(body, candidates).resolved;
}
