/** gh-117: the delivery workflow as policy data, not control flow.
 *
 *  `lifecycle.workflow` in underwright.policy.json declares:
 *    - `phases`: ordered list. Each phase has an `id`, optional `applies_to` /
 *      `skip_types` (task types that pass through it), and `gates` (named exit
 *      checks the store runs when the phase ends).
 *    - `transitions`: allowed task status moves, `from → [to…]`, with `"*"`
 *      as a wildcard on either side.
 *
 *  The shipped default is today's lifecycle:
 *  groom → claim → implement → review → verify → done, the groom phase
 *  gated by the Definition of Ready and skipped for meta types, and every
 *  status transition allowed. A policy with no `workflow` block behaves
 *  exactly as before.
 *
 *  Lifecycle code reads the definition through the helpers below:
 *    - `phaseAppliesTo` decides whether a task type passes through a phase
 *      (groom.ts `needsGroom`).
 *    - `phaseHasGate` decides whether an exit gate runs (groom.ts
 *      `groomExitGate` checks `dor` on the groom phase).
 *    - `transitionAllowed` is consulted by both stores' setTaskStatus.
 *
 *  Pure module: no store, no I/O. */
import type { Policy } from "./policy.js";

/** Exit gates the code knows how to run, keyed by the name used in policy. */
export const KNOWN_GATES = {
  /** Definition of Ready on every subject a groom task blocks (gh-84). */
  dor: "Definition of Ready on the subjects the phase task blocks",
} as const;
export type GateName = keyof typeof KNOWN_GATES;

export interface WorkflowPhase {
  id: string;
  description?: string;
  /** Task types that pass through the phase. Omitted = all types. */
  applies_to?: string[];
  /** Task types that skip the phase (checked after `applies_to`). */
  skip_types?: string[];
  /** Exit gates by name (see KNOWN_GATES). */
  gates?: string[];
}

export interface WorkflowDefinition {
  phases: WorkflowPhase[];
  /** Allowed status moves. `"*"` matches any status. */
  transitions: Record<string, string[]>;
}

export const DEFAULT_WORKFLOW: WorkflowDefinition = {
  phases: [
    {
      id: "groom",
      description: "Backlog hygiene: triage, dedupe, DoR fields (gh-84).",
      skip_types: ["review", "groom", "triage", "retro"],
      gates: ["dor"],
    },
    { id: "claim", description: "An agent takes the lease once dependencies are done." },
    { id: "implement", description: "Branch, build, test, commit." },
    { id: "review", description: "Delivered work waits for review (status in_review)." },
    { id: "verify", description: "Evidence for every ac_id and the Definition of Done." },
    { id: "done", description: "Closed." },
  ],
  transitions: { "*": ["*"] },
};

export class WorkflowConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`invalid lifecycle.workflow: ${problems.join("; ")}`);
  }
}

const strList = (v: unknown, where: string, problems: string[]): string[] | undefined => {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.some(x => typeof x !== "string" || !x.trim())) {
    problems.push(`${where} must be an array of non-empty strings`);
    return undefined;
  }
  return v.map(x => (x as string).trim());
};

/** Validate a raw `lifecycle.workflow` value. Missing parts fall back to the default. */
export function parseWorkflow(raw: unknown): WorkflowDefinition {
  if (raw === undefined || raw === null) return DEFAULT_WORKFLOW;
  const problems: string[] = [];
  if (typeof raw !== "object" || Array.isArray(raw)) throw new WorkflowConfigError(["must be an object"]);
  const r = raw as Record<string, unknown>;

  let phases = DEFAULT_WORKFLOW.phases;
  if (r.phases !== undefined) {
    if (!Array.isArray(r.phases)) problems.push("phases must be an array");
    else {
      const seen = new Set<string>();
      phases = r.phases.map((p, i) => {
        const where = `phases[${i}]`;
        if (!p || typeof p !== "object") { problems.push(`${where} must be an object`); return { id: `#${i}` }; }
        const ph = p as Record<string, unknown>;
        const id = typeof ph.id === "string" ? ph.id.trim() : "";
        if (!id) problems.push(`${where}.id is required`);
        else if (seen.has(id)) problems.push(`${where}.id "${id}" is duplicated`);
        seen.add(id);
        const gates = strList(ph.gates, `${where}.gates`, problems);
        for (const g of gates ?? []) {
          if (!(g in KNOWN_GATES)) problems.push(`${where}.gates: unknown gate "${g}" (known: ${Object.keys(KNOWN_GATES).join(", ")})`);
        }
        const out: WorkflowPhase = { id };
        if (typeof ph.description === "string") out.description = ph.description;
        const applies = strList(ph.applies_to, `${where}.applies_to`, problems);
        const skip = strList(ph.skip_types, `${where}.skip_types`, problems);
        if (applies) out.applies_to = applies;
        if (skip) out.skip_types = skip;
        if (gates) out.gates = gates;
        return out;
      });
    }
  }

  let transitions = DEFAULT_WORKFLOW.transitions;
  if (r.transitions !== undefined) {
    if (!r.transitions || typeof r.transitions !== "object" || Array.isArray(r.transitions)) {
      problems.push("transitions must be an object of status → [status…]");
    } else {
      transitions = {};
      for (const [from, to] of Object.entries(r.transitions as Record<string, unknown>)) {
        const list = strList(to, `transitions.${from}`, problems);
        if (list) transitions[from] = list;
      }
    }
  }

  if (problems.length) throw new WorkflowConfigError(problems);
  return { phases, transitions };
}

/** The workflow in force for `policy`. */
export function getWorkflow(policy: Policy | null | undefined): WorkflowDefinition {
  return parseWorkflow(policy?.lifecycle?.workflow);
}

export function getPhase(wf: WorkflowDefinition, id: string): WorkflowPhase | undefined {
  return wf.phases.find(p => p.id === id);
}

/** Does a task of `type` pass through phase `id`? A phase absent from the workflow applies to nobody. */
export function phaseAppliesTo(wf: WorkflowDefinition, id: string, type: string | null | undefined): boolean {
  const phase = getPhase(wf, id);
  if (!phase) return false;
  const t = type || "default";
  if (phase.applies_to && !phase.applies_to.includes(t) && !phase.applies_to.includes("*")) return false;
  return !phase.skip_types?.includes(t);
}

/** Is exit gate `gate` declared on phase `id`? */
export function phaseHasGate(wf: WorkflowDefinition, id: string, gate: GateName): boolean {
  return !!getPhase(wf, id)?.gates?.includes(gate);
}

/** May a task move `from → to`? Same-status writes are always allowed (they are no-ops). */
export function transitionAllowed(wf: WorkflowDefinition, from: string, to: string): boolean {
  if (from === to) return true;
  const targets = [...(wf.transitions[from] ?? []), ...(wf.transitions["*"] ?? [])];
  return targets.includes(to) || targets.includes("*");
}

export function transitionError(taskId: string, from: string, to: string): string {
  return `workflow does not allow ${from} → ${to} for task ${taskId} (policy lifecycle.workflow.transitions)`;
}
