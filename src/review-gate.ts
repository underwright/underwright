import { IStore } from "./istore.js";
import { telemetry } from "./telemetry.js";

/** Check whether a subject task has implementation evidence sufficient for review dispatch.
 *  Returns the skip reason if insufficient, or null if the gate passes.
 */
export interface ReviewGateResult {
  ok: boolean;
  skipReason: SkipReason | null;
  summary: string;
}

/** Evidence gate: the subject must carry implementation evidence — at minimum a
 *  non-blocked handoff/implementation artifact plus test evidence per the subject's
 *  DoD, not merely `in_review` status.
 */
export async function checkSubjectEvidence(store: IStore, subjectId: string, agentId: string): Promise<ReviewGateResult> {
  const task = await store.getTask(subjectId);
  if (!task) {
    return { ok: false, skipReason: "no_workspace", summary: `subject task ${subjectId} not found` };
  }

  // The subject must not be blocked — if it's blocked, a review cannot be meaningfully dispatched.
  if (task.status === "blocked") {
    return { ok: false, skipReason: "blocked_deps", summary: `subject task ${subjectId} is blocked` };
  }

  // The subject must have ac_ids that include test evidence.
  const acIds = task.ac_ids instanceof Array ? task.ac_ids : (JSON.parse(task.ac_ids) as string[]);
  const hasTestAc = acIds.some((a: string) => a === "tests" || a === "test_run");
  if (!hasTestAc) {
    return { ok: false, skipReason: "no_test_evidence", summary: `subject task ${subjectId} missing test evidence (ac_ids=${JSON.stringify(acIds)})` };
  }

  // The subject must have a non-blocked implementation artifact (handoff or design review).
  // Look for artifacts of kind 'handoff' or 'review' that are not themselves blocked.
  const artifacts = await store.listArtifacts(subjectId);
  const hasImplementationArtifact = artifacts.some(
    (a: { kind: string; status?: string; title: string }) => 
      (a.kind === "handoff" || a.kind === "review") && 
      a.status !== "blocked"
  );
  if (!hasImplementationArtifact) {
    return { ok: false, skipReason: "no_impl_artifact", summary: `subject task ${subjectId} missing non-blocked implementation artifact` };
  }

  // Gate passes — the subject has test evidence and a non-blocked implementation artifact.
  telemetry().event("review_evidence_gate_pass", { subject_id: subjectId, agent_id: agentId, task_type: task.type, status: task.status });
  return { ok: true, skipReason: null, summary: `subject task ${subjectId} passes evidence gate` };
}

export { checkSubjectEvidence as checkEvidence };