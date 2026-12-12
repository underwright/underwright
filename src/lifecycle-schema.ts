/** gh-366: the declarative SDLC lifecycle — data, not procedure.
 *
 *  This module is the *schema* half of the lifecycle engine: the versioned
 *  data format, the built-in default lifecycle (today's hard-coded behaviour
 *  written down exactly), and validation of policy-supplied pipelines. It has
 *  no imports so policy.ts can validate `lifecycle` at load time without an
 *  import cycle. The evaluator lives in lifecycle.ts.
 *
 *  Safety model (see docs/adr/0016-data-driven-lifecycle.md): policy is data,
 *  never code. Gates and effects are a closed vocabulary of named, built-in
 *  predicates/actions with typed params; conditions are flat AND-of-ORs over
 *  task fields. A pipeline may only ADD gates to a built-in transition — it
 *  can never remove the evidence/claim/dependency invariants. */

/** Bump on any incompatible change to the format below. Policy files that
 *  declare a newer `lifecycle.version` are rejected at load. */
export const LIFECYCLE_SCHEMA_VERSION = 1;

/** Stored task statuses. Stages are fixed in v1 (the tasks.status column and
 *  every dashboard/sweeper speak these); pipelines shape the gates between them. */
export const LIFECYCLE_STAGES = ["open", "claimed", "in_review", "blocked", "done"] as const;
export type LifecycleStage = typeof LIFECYCLE_STAGES[number];

/** Built-in gate vocabulary. Each id maps to one predicate in lifecycle.ts. */
export const BUILTIN_GATE_IDS = [
  "not_done",            // task is not already done
  "lease_available",     // no live claim held by another agent
  "claim_held_by_actor", // a claim exists and the actor holds it
  "not_claimed_by_other",// unclaimed, or claimed by the actor
  "unclaimed",           // no claim row at all
  "lease_expired",       // a claim exists and its lease has run out
  "deps_satisfied",      // no unfinished task_dependencies blockers
  "dor_ready",           // policy `dor` Definition of Ready
  "review_independent",  // reviewer is not the subject's implementer
  "acs_proven",          // every ac_id is cited by some evidence row
  "evidence_present",    // with no ac_ids, at least one evidence row
  "sweeper_close_out",   // sweeper actor only closes fully-proven, unblocked work
  "groom_exit",          // groom task: every subject it blocks passes the DoR
  "dod",                 // policy `dod` + repo rubric Definition of Done
  "delivered",           // completion evidence, no blocked artifact after it
  "undelivered",         // negation of delivered (reconciliation)
  "stored_blocked",      // stored status is blocked (explicit reopen)
  "dep_reopen_enabled",  // policy watch.unblock has a dep_satisfied→reopen rule
] as const;

/** Parametric gates a pipeline may add. */
export const PIPELINE_GATE_IDS = [
  "artifact",            // { kind, min? } — at least `min` artifacts of kind
  "evidence_kind",       // { kind, exit_code? } — an evidence row of kind
  "independent_evidence",// { kind? = "review" } — evidence of kind from someone other than the claim holder
  "field_set",           // { field: "estimate"|"description"|"spec_ref"|"cluster"|"severity" }
] as const;

export type GateId = typeof BUILTIN_GATE_IDS[number] | typeof PIPELINE_GATE_IDS[number];
export const ALL_GATE_IDS: readonly string[] = [...BUILTIN_GATE_IDS, ...PIPELINE_GATE_IDS];

/** Declared side effects. Each names the audit actions that prove it ran,
 *  so side-effect status is read from the events table, not guessed. `on`
 *  says whose events carry them: the task itself (default) or the tasks it
 *  blocks (data.blocker_id = this task). Empty audit_actions = untracked. */
export const EFFECTS: Record<string, { audit_actions: string[]; desc: string; on?: "self" | "dependents" }> = {
  audit: { audit_actions: [], desc: "audit event for the transition itself (always)" },
  notify_watchers: { audit_actions: [], desc: "mailbox note to task watchers" },
  lock_ownership_paths: { audit_actions: [], desc: "claim resource locks for ownership.paths" },
  release_claim: { audit_actions: [], desc: "delete the claim row" },
  unblock_dependents: { audit_actions: ["unblocked", "blocker_completed"], on: "dependents", desc: "re-evaluate dependents; reopen blocked ones when policy allows; post blocker-resolved note" },
  spawn_rubric_review: { audit_actions: ["review_spawned", "review_spawn_failed"], desc: "repo rubric review.auto creates a linked review task" },
  // `dispatched` is audited on the *next* task, not this one — untracked here.
  dispatch_next: { audit_actions: [], desc: "dispatcher mails the actor its next task (audited as `dispatched` on that task)" },
  notify_human: { audit_actions: [], desc: "human_notify webhook (task_completed / claim_reclaimed)" },
  post_note: { audit_actions: [], desc: "post a blocker-resolved note artifact" },
};

/** Flat, declarative condition: every present field must match (AND); list
 *  fields match any member (OR). No expressions — not a scripting language. */
export interface LifecycleCondition {
  types?: string[];
  not_types?: string[];
  estimates?: string[];
  severities?: string[];
  /** owner/name, from spec_ref */
  repos?: string[];
  /** task has review_of set */
  has_review_of?: boolean;
  /** actor ids (e.g. "sweeper") */
  actors?: string[];
  not_actors?: string[];
}
const CONDITION_KEYS = ["types", "not_types", "estimates", "severities", "repos", "has_review_of", "actors", "not_actors"];

export interface GateRef {
  gate: GateId | string;
  when?: LifecycleCondition;
  /** Parametric gates: artifact{kind,min}, evidence_kind{kind,exit_code}, ... */
  kind?: string;
  min?: number;
  exit_code?: number;
  field?: string;
  /** Free-text shown in the unmet-gate message. */
  desc?: string;
}

export interface LifecycleTransition {
  id: string;
  /** Source stages; ["*"] means any stage. */
  from: string[];
  to: LifecycleStage;
  /** The store method / tool that performs it. */
  trigger: string;
  /** Who normally drives it: agent, system (sweeper/watch), operator. */
  actor_class: "agent" | "system" | "operator";
  gates: GateRef[];
  effects: string[];
  desc?: string;
}

export interface LifecycleDefinition {
  version: number;
  stages: readonly string[];
  transitions: LifecycleTransition[];
}

/** Today's lifecycle, exactly as SqliteStore/PgStore enforce it (gh-366 AC:
 *  "current hard-coded lifecycle represented exactly as built-in default
 *  data"). Gate order matches the order the store checks them, so the first
 *  unmet gate is the error the store returns. test/lifecycle.test.ts holds
 *  the evaluator to the store's verdict on both backends. */
export const BUILTIN_LIFECYCLE: LifecycleDefinition = Object.freeze({
  version: LIFECYCLE_SCHEMA_VERSION,
  stages: LIFECYCLE_STAGES,
  transitions: [
    {
      id: "claim", from: ["open", "claimed", "in_review", "blocked"], to: "claimed",
      trigger: "claim_task", actor_class: "agent",
      gates: [
        { gate: "not_done" }, { gate: "lease_available" }, { gate: "deps_satisfied" },
        { gate: "dor_ready" }, { gate: "review_independent", when: { has_review_of: true } },
      ],
      effects: ["audit", "lock_ownership_paths"],
      desc: "take a lease on the task",
    },
    {
      id: "release", from: ["*"], to: "open", trigger: "release_task", actor_class: "agent",
      gates: [{ gate: "claim_held_by_actor" }],
      effects: ["audit", "release_claim", "dispatch_next"],
      desc: "give the task back to the pool",
    },
    {
      id: "complete", from: ["open", "claimed", "in_review", "blocked"], to: "done",
      trigger: "complete_task", actor_class: "agent",
      gates: [
        { gate: "not_claimed_by_other" }, { gate: "acs_proven" }, { gate: "evidence_present" },
        { gate: "sweeper_close_out", when: { actors: ["sweeper"] } },
        { gate: "groom_exit", when: { types: ["groom"] } }, { gate: "dod" },
      ],
      effects: ["audit", "release_claim", "notify_watchers", "unblock_dependents", "spawn_rubric_review", "dispatch_next", "notify_human"],
      desc: "evidence-gated completion",
    },
    {
      id: "submit_review", from: ["open", "claimed", "blocked", "done"], to: "in_review",
      trigger: "set_status(in_review)", actor_class: "system",
      gates: [{ gate: "delivered" }],
      effects: ["audit", "notify_watchers", "unblock_dependents"],
      desc: "review gate (review-gate.ts) parks delivered work for acceptance",
    },
    {
      id: "block", from: ["open", "claimed", "in_review", "done"], to: "blocked",
      trigger: "set_status(blocked)", actor_class: "operator", gates: [],
      effects: ["audit", "notify_watchers"],
      desc: "park the task (blocked artifacts are the agent path)",
    },
    {
      id: "reopen", from: ["blocked"], to: "open", trigger: "reopen_task", actor_class: "operator",
      gates: [{ gate: "deps_satisfied" }, { gate: "stored_blocked" }],
      effects: ["audit", "notify_watchers", "post_note"],
      desc: "blocked → open once dependencies are done",
    },
    {
      id: "dep_reopen", from: ["blocked"], to: "open", trigger: "unblock_dependents", actor_class: "system",
      gates: [{ gate: "deps_satisfied" }, { gate: "dep_reopen_enabled" }],
      effects: ["audit", "notify_watchers", "post_note"],
      desc: "automatic reopen when the last blocker finishes (watch.unblock)",
    },
    {
      id: "reconcile", from: ["in_review"], to: "blocked", trigger: "reconcile_in_review", actor_class: "system",
      gates: [{ gate: "unclaimed" }, { gate: "undelivered" }],
      effects: ["audit", "notify_watchers"],
      desc: "gh-286: in_review without completion evidence is a fossil",
    },
    {
      id: "lease_expiry", from: ["claimed"], to: "open", trigger: "sweep_expired_claims", actor_class: "system",
      gates: [{ gate: "lease_expired" }],
      effects: ["audit", "release_claim", "notify_watchers", "notify_human"],
      desc: "lease sweeper reclaims an expired claim",
    },
    {
      id: "force_open", from: ["claimed", "in_review", "blocked", "done"], to: "open", trigger: "set_status(open)", actor_class: "operator", gates: [],
      effects: ["audit", "notify_watchers"],
      desc: "operator/sync override: setTaskStatus(open) is ungated",
    },
    {
      id: "force_done", from: ["open", "claimed", "in_review", "blocked"], to: "done", trigger: "set_status(done)", actor_class: "system", gates: [],
      effects: ["audit", "notify_watchers", "unblock_dependents"],
      desc: "GitHub sync (issue closed / PR merged) closes the task; ungated — the merge is the evidence",
    },
  ],
}) as LifecycleDefinition;

/** Per-type pipeline in policy: `lifecycle.pipelines.<type>`. */
export interface PipelineSpec {
  /** gh-84 groom stage on/off (unchanged semantics; see groom.ts). */
  groom?: boolean;
  /** transition id → extra gates (only additive). */
  transitions?: Record<string, { require?: GateRef[] }>;
  desc?: string;
}

export interface LifecyclePolicy {
  enabled?: boolean;
  version?: number;
  pipelines?: Record<string, PipelineSpec>;
  [k: string]: unknown;
}

export class LifecycleConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`invalid lifecycle policy:\n  - ${problems.join("\n  - ")}`);
    this.name = "LifecycleConfigError";
  }
}

const isStrList = (v: unknown) => Array.isArray(v) && v.every(x => typeof x === "string");

/** Transitions whose pipeline `require` gates the stores enforce in v1.
 *  Gates on any other transition would be reported but never enforced, so
 *  the validator refuses them rather than letting the view lie. */
export const ENFORCED_PIPELINE_TRANSITIONS: readonly string[] = ["claim", "complete"];

/** Validate `policy.lifecycle`. Returns problem strings (empty = valid).
 *  Unknown gates, unknown transitions, malformed conditions and a future
 *  schema version are all rejected — a typo must not silently drop a gate. */
export function validateLifecyclePolicy(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (typeof raw !== "object" || Array.isArray(raw)) return ["lifecycle must be an object"];
  const lc = raw as LifecyclePolicy;
  const problems: string[] = [];
  if (lc.version !== undefined && (typeof lc.version !== "number" || lc.version > LIFECYCLE_SCHEMA_VERSION || lc.version < 1)) {
    problems.push(`lifecycle.version ${String(lc.version)} unsupported (this build speaks ≤ ${LIFECYCLE_SCHEMA_VERSION})`);
  }
  if (lc.pipelines === undefined) return problems;
  if (typeof lc.pipelines !== "object" || Array.isArray(lc.pipelines)) return [...problems, "lifecycle.pipelines must be an object"];
  const known = new Set(BUILTIN_LIFECYCLE.transitions.map(t => t.id));
  for (const [type, spec] of Object.entries(lc.pipelines)) {
    const at = `lifecycle.pipelines.${type}`;
    if (!spec || typeof spec !== "object" || Array.isArray(spec)) { problems.push(`${at} must be an object`); continue; }
    if (spec.groom !== undefined && typeof spec.groom !== "boolean") problems.push(`${at}.groom must be boolean`);
    if (spec.transitions === undefined) continue;
    if (!spec.transitions || typeof spec.transitions !== "object") { problems.push(`${at}.transitions must be an object`); continue; }
    for (const [tid, tspec] of Object.entries(spec.transitions)) {
      const tat = `${at}.transitions.${tid}`;
      if (!known.has(tid)) { problems.push(`${tat}: unknown transition (known: ${[...known].join(", ")})`); continue; }
      if (!ENFORCED_PIPELINE_TRANSITIONS.includes(tid)) { problems.push(`${tat}: pipeline gates are only enforced on ${ENFORCED_PIPELINE_TRANSITIONS.join(", ")} in schema v${LIFECYCLE_SCHEMA_VERSION}`); continue; }
      const req = (tspec as any)?.require;
      if (!Array.isArray(req)) { problems.push(`${tat}.require must be an array`); continue; }
      req.forEach((g: any, i: number) => {
        const gat = `${tat}.require[${i}]`;
        if (!g || typeof g !== "object" || typeof g.gate !== "string") { problems.push(`${gat}: needs a gate id`); return; }
        if (!ALL_GATE_IDS.includes(g.gate)) { problems.push(`${gat}: unknown gate '${g.gate}'`); return; }
        if ((g.gate === "artifact" || g.gate === "evidence_kind") && typeof g.kind !== "string") problems.push(`${gat}: ${g.gate} needs kind`);
        if (g.gate === "field_set" && !["estimate", "description", "spec_ref", "cluster", "severity"].includes(g.field)) problems.push(`${gat}: field_set needs field estimate|description|spec_ref|cluster|severity`);
        if (g.min !== undefined && (!Number.isInteger(g.min) || g.min < 1)) problems.push(`${gat}: min must be a positive integer`);
        if (g.exit_code !== undefined && !Number.isInteger(g.exit_code)) problems.push(`${gat}: exit_code must be an integer`);
        if (g.when !== undefined) {
          if (!g.when || typeof g.when !== "object" || Array.isArray(g.when)) { problems.push(`${gat}.when must be an object`); return; }
          for (const [k, v] of Object.entries(g.when)) {
            if (!CONDITION_KEYS.includes(k)) problems.push(`${gat}.when.${k}: unknown condition`);
            else if (k === "has_review_of" ? typeof v !== "boolean" : !isStrList(v)) problems.push(`${gat}.when.${k}: wrong type`);
          }
        }
      });
    }
  }
  return problems;
}
