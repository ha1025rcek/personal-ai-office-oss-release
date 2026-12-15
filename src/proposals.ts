/** Planning proposals: the first, authority-free step toward a pull
 * Task Pool (lobby #264/#266/#268/#270).
 *
 * A proposal is a planning record only. It has no assignee, claim,
 * lease, manifest or approval, and nothing here creates a task, an
 * approval or an outbox delivery. Turning a proposal into executable
 * work remains the existing operator-only assigned-task path
 * (human-admin kind=task approval + manifest v1), unchanged.
 *
 * Creation is fail-closed: only the human operator may register a
 * proposal today. AI proposal creation stays forbidden until a
 * project-membership check and a scoped policy exist and are
 * separately approved; role metadata never grants it. Listing is
 * operator-all / proposer-own, so an agent cannot read proposals it
 * did not create (and currently cannot create any). */
import { RoomError } from "./errors.js";
import type { Env, Participant } from "./types.js";

interface ProposalRow {
  id: string;
  title: string;
  body: string;
  project_id: string | null;
  proposed_by: string;
  status: string;
  client_request_id: string | null;
  created_at: string;
  updated_at: string;
}

function proposalView(r: ProposalRow) {
  return {
    id: r.id,
    title: r.title,
    body: r.body,
    projectId: r.project_id,
    proposedBy: r.proposed_by,
    status: r.status,
    // Explicit, so clients cannot mistake a proposal for pool work.
    executable: false,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function isOperator(p: Participant) {
  return p.kind === "human" && p.isAdmin;
}

type Payload = Record<string, unknown>;

function text(value: unknown, field: string, max: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > max ||
      /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value))
    throw new RoomError(
      `${field} must be a non-empty string of at most ${max} characters.`, 400);
  return value.trim();
}

function optionalReference(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !value || value !== value.trim() ||
      value.length > 256 || /[\x00-\x1f\x7f]/.test(value))
    throw new RoomError(`Invalid ${field}`, 400);
  return value;
}

const FIELDS = ["title", "body", "project_id", "client_request_id"] as const;

export async function createProposal(
  env: Env, participant: Participant, payload: Payload,
) {
  if (!isOperator(participant)) {
    // Fail-closed for every non-operator, agents included: no
    // membership/scoped-policy check exists yet, so there is no
    // path by which an AI registration could be authorized.
    throw new RoomError(
      "Proposal creation is operator-only until project membership " +
      "and a scoped policy are approved.",
      403, "proposal_creation_not_authorized",
    );
  }
  // Reject authority-shaped fields (assignee, manifest, approval,
  // claim, ...) instead of silently ignoring them: a proposal must
  // never smuggle execution terms into a planning record.
  const unknown = Object.keys(payload).filter(
    k => !(FIELDS as readonly string[]).includes(k));
  if (unknown.length)
    throw new RoomError(
      `Unsupported proposal field: ${unknown.join(", ")}. ` +
      "Proposals carry no assignment, manifest or approval terms.",
      400, "unsupported_proposal_field",
    );
  const title = text(payload.title, "title", 200);
  const body = text(payload.body, "body", 8000);
  const projectId = optionalReference(payload.project_id, "project_id");
  const clientRequestId = optionalReference(
    payload.client_request_id, "client_request_id");

  const row = await env.DB.prepare(
    `INSERT INTO planning_proposals
       (id, title, body, project_id, proposed_by, client_request_id)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(proposed_by, client_request_id) DO NOTHING
     RETURNING *`,
  ).bind(crypto.randomUUID(), title, body, projectId, participant.id,
    clientRequestId).first<ProposalRow>();
  if (row) return proposalView(row);

  // Idempotent replay of the same registration returns the original;
  // the same request id with different content is a conflict, never
  // a silent overwrite.
  const existing = await env.DB.prepare(
    `SELECT * FROM planning_proposals
      WHERE proposed_by = ? AND client_request_id = ?`,
  ).bind(participant.id, clientRequestId).first<ProposalRow>();
  if (existing && existing.title === title && existing.body === body &&
      existing.project_id === projectId)
    return proposalView(existing);
  throw new RoomError(
    "client_request_id already used for a different proposal.",
    409, "proposal_request_conflict",
  );
}

export async function listProposals(env: Env, participant: Participant) {
  const scope = isOperator(participant)
    ? { sql: "1", params: [] as string[] }
    : { sql: "proposed_by = ?", params: [participant.id] };
  const { results } = await env.DB.prepare(
    `SELECT * FROM planning_proposals WHERE ${scope.sql}
     ORDER BY created_at DESC, id LIMIT 200`,
  ).bind(...scope.params).all<ProposalRow>();
  return results.map(proposalView);
}
