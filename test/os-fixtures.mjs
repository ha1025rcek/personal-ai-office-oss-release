// Synthetic OS v0.1 documents. No live registry, output IDs or approvals.
export function manifest(overrides = {}) {
  return {
    schema_version: "0.1",
    task_id: "sample",
    revision: 1,
    project_id: "sample-project",
    base_revision: 0,
    assigned_agent_id: "agent-helper-01",
    policy_commit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    registry_revision: 1,
    created_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + 3600_000).toISOString(),
    status: "ready",
    classification: "L0",
    objective: "Check a synthetic document",
    input_refs: ["sample-input"],
    authorized_actions: [{ action: "read", target_ref: "sample-input" }],
    forbidden_actions: ["overwrite", "delete"],
    output_location: "sample-output",
    acceptance_criteria: ["Document is valid"],
    approval_ref: "sample-approval",
    ...overrides,
  };
}

export function receipt(m, overrides = {}) {
  return {
    schema_version: "0.1",
    task_id: m.task_id,
    task_revision: m.revision,
    agent_id: m.assigned_agent_id,
    created_at: new Date().toISOString(),
    status: "completed",
    completed_items: ["Document checked"],
    pending_items: [],
    blockers: [],
    outputs: [],
    acceptance_results: m.acceptance_criteria.map(criterion => ({
      criterion, result: "pass", evidence: "Synthetic fixture passed validation",
    })),
    ...overrides,
  };
}
