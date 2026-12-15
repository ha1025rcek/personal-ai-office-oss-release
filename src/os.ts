/**
 * Personal AI OS pilot v0.1, executable subset. See docs/OS-INTEGRATION.md.
 * Documents are untrusted claims. Authorization belongs to the queue, never
 * to a manifest, a receipt or a generated proposal.
 */
import { z } from "zod";
import { RoomError } from "./errors.js";

// Format compatibility never grants execution authority. Change the pin
// only on explicit approval of a new OS index, never by following HEAD.
export const TASK_SCHEMA_VERSION = "0.1";
export const APPROVED_POLICY_COMMIT = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);
const revision = z.number().int().safe().positive();
const text = z.string().refine(value => value.trim().length > 0);
const ref = text.refine(value => value === value.trim() && !/[\u0000-\u001f\u007f]/.test(value));
const target = ref.refine(value => !value.includes("*") && !/(^|\/)\.{1,2}(\/|$)/.test(value));
const timestamp = z.string().datetime({ offset: true }).refine(value =>
  /T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/.test(value)
  && Number.isFinite(Date.parse(value)));
const unique = (items: string[]) => new Set(items).size === items.length;
const requiredList = z.array(text).min(1).refine(unique);
const list = z.array(text).refine(unique);

const manifestSchema = z.object({
  schema_version: z.literal(TASK_SCHEMA_VERSION),
  task_id: id,
  revision,
  project_id: id,
  base_revision: z.number().int().safe().nonnegative(),
  assigned_agent_id: id,
  policy_commit: z.literal(APPROVED_POLICY_COMMIT),
  registry_revision: revision,
  created_at: timestamp,
  expires_at: timestamp,
  status: z.literal("ready"),
  classification: z.enum(["L0", "L1"]),
  objective: text,
  input_refs: z.array(target).min(1).refine(unique),
  authorized_actions: z.array(z.object({
    action: z.enum(["read", "create_new"]),
    target_ref: target,
  }).strict()).min(1),
  forbidden_actions: requiredList,
  output_location: target,
  acceptance_criteria: requiredList,
  approval_ref: ref,
}).strict();

export type Manifest = z.infer<typeof manifestSchema>;

export function validateManifest(input: unknown): Manifest {
  return parseManifest(input, true);
}

function parseManifest(input: unknown, forExecution: boolean): Manifest {
  const result = manifestSchema.safeParse(input);
  if (!result.success) throw new RoomError("Invalid OS task manifest.", 400);
  const m = result.data;
  const now = Date.now();
  if (Date.parse(m.created_at) > now ||
      Date.parse(m.expires_at) <= Date.parse(m.created_at) ||
      (forExecution && Date.parse(m.expires_at) <= now))
    throw new RoomError("Manifest is outside its execution window.", 400);
  const inputs = new Set(m.input_refs);
  const forbidden = new Set(m.forbidden_actions);
  const seen = new Set<string>();
  for (const { action, target_ref } of m.authorized_actions) {
    const key = action + ":" + target_ref;
    if (seen.has(key) || forbidden.has(action) ||
        (action === "read" ? !inputs.has(target_ref) : target_ref !== m.output_location))
      throw new RoomError("Action conflicts with manifest scope.", 400);
    seen.add(key);
  }
  return m;
}

const verification = z.enum(["verified", "unverified"]);
const outputSchema = z.object({
  file_id: ref,
  url: ref.refine(value => {
    try {
      const url = new URL(value);
      return /^https:\/\//i.test(value) && url.protocol === "https:" && !url.username && !url.password;
    } catch {
      return false;
    }
  }),
  parent_ref: ref,
  readback_status: verification,
  content_verification: verification,
  permission_verification: verification,
}).strict();
const receiptSchema = z.object({
  schema_version: z.literal(TASK_SCHEMA_VERSION),
  task_id: id,
  task_revision: revision,
  agent_id: id,
  created_at: timestamp,
  status: z.enum(["blocked", "partial", "ready_for_review", "completed"]),
  completed_items: list,
  pending_items: list,
  blockers: list,
  outputs: z.array(outputSchema),
  acceptance_results: z.array(z.object({
    criterion: text,
    result: z.enum(["pass", "fail", "unverified"]),
    evidence: text,
  }).strict()).min(1),
}).strict();

export type Receipt = z.infer<typeof receiptSchema>;

export function validateReceipt(input: unknown, manifest: Manifest): Receipt {
  const result = receiptSchema.safeParse(input);
  if (!result.success) throw new RoomError("Invalid OS task receipt.", 400);
  const r = result.data;
  const created = Date.parse(r.created_at);
  if (r.task_id !== manifest.task_id || r.task_revision !== manifest.revision ||
      r.agent_id !== manifest.assigned_agent_id || created < Date.parse(manifest.created_at) ||
      created >= Date.parse(manifest.expires_at) || created > Date.now())
    throw new RoomError("Receipt identity or timestamp mismatch.", 400);

  const missing = new Set(manifest.acceptance_criteria);
  if (r.acceptance_results.some(item => !missing.delete(item.criterion)) || missing.size)
    throw new RoomError("Report every approved criterion exactly once.", 400);

  const creates = manifest.authorized_actions.some(item => item.action === "create_new");
  if ((!creates && r.outputs.length) ||
      !unique(r.outputs.map(output => output.file_id)) ||
      r.outputs.some(output => output.parent_ref !== manifest.output_location))
    throw new RoomError("Receipt output is duplicated or outside approved scope.", 400);

  if (r.status === "completed" && (
    !r.completed_items.length || r.pending_items.length || r.blockers.length ||
    r.acceptance_results.some(item => item.result !== "pass") ||
    (creates && !r.outputs.length) ||
    r.outputs.some(output => output.readback_status !== "verified" ||
      output.content_verification !== "verified" || output.permission_verification !== "verified")
  )) throw new RoomError("Completion requires evidence and verified results.", 400);
  return r;
}

// Stable across JSON object key order. Array order and string contents matter.
function canonical(value: unknown, depth = 0): string {
  if (depth > 32) throw new RoomError("Document nested too deeply.", 400);
  if (value === null || typeof value === "boolean" || typeof value === "string" ||
      (typeof value === "number" && Number.isFinite(value))) return JSON.stringify(value);
  if (Array.isArray(value))
    return "[" + value.map(v => canonical(v, depth + 1)).join(",") + "]";
  if (typeof value !== "object") throw new RoomError("Expected a JSON value.", 400);
  const record = value as Record<string, unknown>;
  return "{" + Object.keys(record).sort().map(key =>
    JSON.stringify(key) + ":" + canonical(record[key], depth + 1)).join(",") + "}";
}

export async function digest(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(canonical(value));
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Read-only projection of a previously approved record. Never reopens its
 * execution window. Export aggregate observations and synthetic test ideas,
 * never task prose, evidence, user content, file links or approval handles.
 */
export async function toOSProposals(manifest: unknown, receipt: unknown) {
  const m = parseManifest(manifest, false);
  const r = validateReceipt(receipt, m);
  const fingerprint = await digest({ manifest: m, receipt: r });
  const source_ref = "sha256:" + fingerprint;
  const passed = r.acceptance_results.filter(item => item.result === "pass").length;
  const creates = m.authorized_actions.some(item => item.action === "create_new");
  const observed = `Agent reported ${r.status}; ${passed}/${r.acceptance_results.length} criteria passed.`;
  const check = creates
    ? "Require output readback, content and permissions at the approved parent."
    : "Check every criterion against evidence without writing an output.";
  const regression = creates
    ? "Submit a synthetic completed receipt with unverified output permissions."
    : "Submit a synthetic completed receipt missing one approved criterion.";

  return {
    approval_required: true,
    policy_commit: m.policy_commit,
    source_ref,
    // OS memory-change-event is L1/L2 only. Never relabel L0 as L1.
    memory: m.classification === "L1" ? {
      event_id: "office-" + fingerprint,
      agent_id: m.assigned_agent_id,
      record_id: "office-" + await digest([m.project_id, m.task_id, m.revision]),
      classification: m.classification,
      category: "task-execution",
      base_revision: 0,
      base_hash: null,
      statement: observed,
      source_kind: "agent_report",
      source_ref,
      source_as_of: new Date(r.created_at).toISOString().slice(0, 10),
      operation: "observe",
      sensitive: false,
    } : null,
    skill: {
      target: "skills/task-execution/SKILL.md",
      proposed_check: check,
      before_after_evaluation_required: true,
      independent_review_required: true,
    },
    eval: {
      target: "evals/behavioral-cases.md",
      synthetic_case: regression,
      expected: "Reject completion and leave the claim unchanged.",
    },
    learning: {
      task_type: creates ? "create_new" : "read",
      observation: observed,
      evidence_ref: source_ref,
      proposed_change: check,
      regression_test: regression,
      estimated_savings: null,
    },
  };
}
