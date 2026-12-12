/** gh-366: lifecycle transition evaluator.
 *
 *  Pure: given a task snapshot (LifecycleContext — gathered identically by
 *  SqliteStore and PgStore through `lifecycleContext`), the built-in
 *  lifecycle (lifecycle-schema.ts) and the per-type pipeline from policy, it
 *  answers "what stage is this task in, which transitions are allowed, which
 *  gates are unmet, what evidence is still required, and what side effects
 *  ran". No I/O, no SQL — so verdicts are identical on both backends.
 *
 *  Built-in gate predicates delegate to the same functions the stores call
 *  (evaluateDoR, evaluateDoD, groomExitGate, reviewIndependenceError,
 *  sweeperCompletionGate) so data and enforcement cannot drift. */
import { evaluateDoD, evaluateDoR, getRubric, type Policy } from "./policy.js";
import { groomExitGate } from "./groom.js";
import { reviewIndependenceError } from "./dispatcher.js";
import { SWEEPER_ACTOR, sweeperCompletionGate } from "./delivery.js";
import { normalizeTimestamp } from "./digest.js";
import { NON_AUTHORS } from "./review-gate.js";
import { repoFromSpecRef } from "./node-dispatch.js";
import {
  BUILTIN_GATE_IDS, BUILTIN_LIFECYCLE, EFFECTS, LIFECYCLE_SCHEMA_VERSION, PIPELINE_GATE_IDS,
  type GateRef, type LifecycleCondition, type LifecycleDefinition, type LifecyclePolicy, type LifecycleTransition,
} from "./lifecycle-schema.js";

export * from "./lifecycle-schema.js";

/** Everything a gate may look at. Stores build it via lifecycleContext. */
export interface LifecycleContext {
  /** getTask() shape: ac_ids array, claim, unfinished_blockers, ledger, ... */
  task: any;
  /** tasks.status as stored (getTask().status is display status: open+blockers → blocked). */
  stored_status: string;
  evidence: any[];
  artifacts: any[];
  /** Subjects a groom task blocks (getTask rows); [] otherwise. */
  groom_subjects: any[];
  /** Implementer of review_of's subject (review tasks only). */
  implementer: string | null;
  /** Recent task events, newest first: { action, actor, created_at, data }. */
  events: { action: string; actor: string; created_at: unknown; data?: unknown }[];
  /** Events on the tasks this one blocks (dependents), newest first — where
   *  effects such as unblock_dependents are audited. */
  dependent_events?: { action: string; actor: string; created_at: unknown; data?: unknown }[];
  /** Who would perform the transition (defaults to the claim holder). */
  actor: string | null;
  policy: Policy;
  now?: Date;
}

export interface UnmetGate { gate: string; reason: string; source: "builtin" | "pipeline" }

export interface TransitionVerdict {
  id: string;
  from: string[];
  to: string;
  trigger: string;
  actor_class: string;
  /** Source stage matches and every applicable gate passes. */
  allowed: boolean;
  /** Source stage matches the task's current stage. */
  applicable: boolean;
  unmet: UnmetGate[];
  effects: string[];
}

const ts = (v: unknown) => { const n = normalizeTimestamp(v); return n ? Date.parse(n) : NaN; };
/** Same parser the stores use for rubric lookup, so view and enforcement agree. */
const repoOf = (specRef: unknown) => repoFromSpecRef(specRef == null ? null : String(specRef));
/** Who implemented the task — never the caller. Mirrors review-gate.ts:
 *  claim holder, then the author of non-review evidence, then an agent
 *  creator. A sweeper/operator closing an unclaimed task must not become
 *  the "implementer" and so let the real implementer's self-review pass. */
const notAuthor = (a: unknown) => !a || a === SWEEPER_ACTOR || NON_AUTHORS.has(String(a));
function implementerOf(c: LifecycleContext): string | null {
  if (c.task.claim?.agent_id) return c.task.claim.agent_id;
  const ev = c.evidence.find(e => e.kind !== "review" && e.kind !== "ci_check" && !notAuthor(e.agent_id));
  if (ev) return ev.agent_id;
  // Last claimant from the audit log (events are newest first).
  const claimed = c.events.find(e => e.action === "claimed" && !notAuthor(e.actor));
  if (claimed) return claimed.actor;
  const cb = c.task.created_by;
  return notAuthor(cb) ? null : cb;
}
const eventData = (d: unknown): any => {
  if (typeof d === "string") { try { return JSON.parse(d); } catch { return null; } }
  return d ?? null;
};
const parseAcs = (v: unknown): string[] => {
  if (Array.isArray(v)) return v.map(String);
  if (typeof v === "string") { try { const p = JSON.parse(v); return Array.isArray(p) ? p.map(String) : []; } catch { return []; } }
  return [];
};

/** Does a declarative condition hold for this task/actor? */
export function conditionHolds(when: LifecycleCondition | undefined, ctx: LifecycleContext): boolean {
  if (!when) return true;
  const t = ctx.task;
  const type = t.type || "default";
  if (when.types && !when.types.includes(type)) return false;
  if (when.not_types && when.not_types.includes(type)) return false;
  if (when.estimates && !when.estimates.includes(String(t.estimate ?? ""))) return false;
  if (when.severities && !when.severities.includes(String(t.severity ?? ""))) return false;
  if (when.repos) { const r = repoOf(t.spec_ref); if (!r || !when.repos.includes(r)) return false; }
  if (when.has_review_of !== undefined && when.has_review_of !== !!t.review_of) return false;
  if (when.actors && !when.actors.includes(ctx.actor ?? "")) return false;
  if (when.not_actors && when.not_actors.includes(ctx.actor ?? "")) return false;
  return true;
}

/** JS mirror of delivery.undeliveredSql: evidence exists and no blocked
 *  artifact is newer than the newest evidence row. */
export function isDelivered(evidence: any[], artifacts: any[]): boolean {
  if (!evidence.length) return false;
  const latest = Math.max(...evidence.map(e => ts(e.created_at)));
  return !artifacts.some(a => a.kind === "blocked" && ts(a.created_at) > latest);
}

function proven(ctx: LifecycleContext): Set<string> {
  return new Set(ctx.evidence.flatMap(e => parseAcs(e.ac_ids)));
}

type GateFn = (ctx: LifecycleContext, ref: GateRef) => string | null;

const GATES: Record<string, GateFn> = {
  not_done: (c) => c.stored_status === "done" ? `task ${c.task.id} is already done` : null,
  lease_available: (c) => {
    const cl = c.task.claim;
    return cl && ts(cl.lease_expires) > (c.now ?? new Date()).getTime() && cl.agent_id !== c.actor
      ? `task ${c.task.id} is claimed by ${cl.agent_id} until ${normalizeTimestamp(cl.lease_expires) ?? cl.lease_expires}` : null;
  },
  claim_held_by_actor: (c) => {
    const cl = c.task.claim;
    if (!cl) return `task ${c.task.id} is not claimed`;
    return cl.agent_id !== c.actor ? `task ${c.task.id} is claimed by ${cl.agent_id}` : null;
  },
  not_claimed_by_other: (c) => {
    const cl = c.task.claim;
    return cl && cl.agent_id !== c.actor ? `task ${c.task.id} is claimed by ${cl.agent_id}` : null;
  },
  unclaimed: (c) => c.task.claim ? `task ${c.task.id} is claimed by ${c.task.claim.agent_id}` : null,
  lease_expired: (c) => {
    const cl = c.task.claim;
    if (!cl) return `task ${c.task.id} is not claimed`;
    return ts(cl.lease_expires) > (c.now ?? new Date()).getTime() ? `lease held by ${cl.agent_id} until ${normalizeTimestamp(cl.lease_expires)}` : null;
  },
  deps_satisfied: (c) => {
    const rem: string[] = c.task.unfinished_blockers ?? [];
    return rem.length ? `task ${c.task.id} is blocked by unfinished tasks: ${rem.join(", ")}` : null;
  },
  dor_ready: (c) => {
    const dor = evaluateDoR({ ...c.task, ac_ids: parseAcs(c.task.ac_ids) }, c.policy);
    return dor.ready ? null : `task ${c.task.id} is not ready to claim: ${dor.missing.join("; ")}. Triage it first (update_task).`;
  },
  review_independent: (c) => {
    if (c.task.type !== "review" || !c.task.review_of || c.task.claim?.agent_id === c.actor || !c.actor) return null;
    return reviewIndependenceError(c.actor, c.implementer, c.task.review_of);
  },
  acs_proven: (c) => {
    const p = proven(c);
    const missing = parseAcs(c.task.ac_ids).filter(ac => !p.has(ac));
    return missing.length ? `unproven acceptance criteria: ${missing.join(", ")}. Attach evidence citing these ac_ids.` : null;
  },
  evidence_present: (c) => parseAcs(c.task.ac_ids).length === 0 && c.evidence.length === 0 ? "no evidence attached. Done requires proof." : null,
  sweeper_close_out: (c) => c.actor === SWEEPER_ACTOR ? sweeperCompletionGate(c.task, parseAcs(c.task.ac_ids)) : null,
  groom_exit: (c) => groomExitGate(c.task, c.groom_subjects, c.policy),
  dod: (c) => {
    const dod = evaluateDoD({
      task: c.task, evidence: c.evidence, artifacts: c.artifacts,
      claimAgent: c.task.claim?.agent_id ?? c.actor, policy: c.policy, rubric: getRubric(repoOf(c.task.spec_ref), c.policy),
    });
    return dod.blocked ? `definition of done not met (${c.task.type}): ${dod.missing.join("; ")}` : null;
  },
  delivered: (c) => isDelivered(c.evidence, c.artifacts) ? null
    : `task ${c.task.id} has no completion evidence (or was blocked after it) — in_review is reserved for delivered work`,
  undelivered: (c) => isDelivered(c.evidence, c.artifacts) ? `task ${c.task.id} has completion evidence` : null,
  stored_blocked: (c) => c.stored_status === "blocked" ? null
    : `task ${c.task.id} is ${c.stored_status}, not blocked — reopen only moves blocked → open`,
  dep_reopen_enabled: (c) => {
    const rules = c.policy.watch?.unblock;
    const on = !!rules?.enabled && Array.isArray(rules.rules) && rules.rules.some(r => r?.dep_satisfied === true && r?.action === "reopen");
    return on ? null : "policy watch.unblock has no {dep_satisfied: true, action: reopen} rule";
  },
  // ---- pipeline (parametric) gates ----
  artifact: (c, g) => {
    const n = c.artifacts.filter(a => a.kind === g.kind).length;
    const min = g.min ?? 1;
    return n >= min ? null : g.desc ?? `missing artifact kind: ${g.kind}${min > 1 ? ` (need ${min}, have ${n})` : ""}`;
  },
  evidence_kind: (c, g) => c.evidence.some(e => e.kind === g.kind && (g.exit_code === undefined || Number(e.exit_code) === g.exit_code))
    ? null : g.desc ?? `missing evidence kind: ${g.kind}${g.exit_code !== undefined ? ` with exit_code ${g.exit_code}` : ""}`,
  independent_evidence: (c, g) => {
    const kind = g.kind ?? "review";
    const holder = implementerOf(c);
    // Fail closed: with no identifiable implementer, independence can't be shown.
    if (!holder) return g.desc ?? `cannot determine the implementer, so ${kind} evidence cannot be shown independent. Claim the task first`;
    return c.evidence.some(e => e.kind === kind && !notAuthor(e.agent_id) && e.agent_id !== holder)
      ? null : g.desc ?? `missing ${kind} evidence from an agent other than ${holder}`;
  },
  field_set: (c, g) => {
    const v = c.task[g.field ?? ""];
    return v !== undefined && v !== null && String(v).trim() !== ""
      ? null : g.desc ?? `task field ${g.field} must be set`;
  },
};

/** Lifecycle with policy pipelines resolved for `type`: built-in gates first
 *  (source "builtin"), then pipeline additions (source "pipeline"). */
export function resolveLifecycle(policy: Policy, type: string | null | undefined): {
  pipeline: string | null;
  definition: LifecycleDefinition;
  pipelineGates: Record<string, GateRef[]>;
} {
  const lc = ((policy as any).lifecycle ?? {}) as LifecyclePolicy;
  const pipes = lc.pipelines && typeof lc.pipelines === "object" ? lc.pipelines : {};
  const t = type || "default";
  const own = (k: string) => Object.prototype.hasOwnProperty.call(pipes, k) && !!(pipes as any)[k];
  const key = own(t) ? t : own("default") ? "default" : null;
  const spec = lc.enabled === false || !key ? undefined : pipes[key];
  const pipelineGates: Record<string, GateRef[]> = {};
  for (const [tid, ts] of Object.entries(spec?.transitions ?? {})) {
    if (Array.isArray(ts?.require)) pipelineGates[tid] = ts.require;
  }
  return {
    pipeline: spec ? key : null,
    definition: BUILTIN_LIFECYCLE,
    pipelineGates,
  };
}

function gateVerdict(g: GateRef, source: UnmetGate["source"], ctx: LifecycleContext): UnmetGate | null {
  if (!conditionHolds(g.when, ctx)) return null;
  const fn = GATES[g.gate];
  if (!fn) return { gate: g.gate, reason: `unknown gate '${g.gate}'`, source };
  const reason = fn(ctx, g);
  return reason ? { gate: g.gate, reason, source } : null;
}

function stageMatches(t: LifecycleTransition, stage: string) {
  return t.from.includes("*") || t.from.includes(stage);
}

/** Evaluate one transition. */
export function evaluateTransition(transitionId: string, ctx: LifecycleContext): TransitionVerdict | null {
  const { definition, pipelineGates } = resolveLifecycle(ctx.policy, ctx.task.type);
  const t = definition.transitions.find(x => x.id === transitionId);
  if (!t) return null;
  const unmet: UnmetGate[] = [];
  for (const g of t.gates) { const u = gateVerdict(g, "builtin", ctx); if (u) unmet.push(u); }
  for (const g of pipelineGates[t.id] ?? []) { const u = gateVerdict(g, "pipeline", ctx); if (u) unmet.push(u); }
  // A self-loop is only applicable when declared explicitly (claim lists
  // "claimed": re-claim / expired-lease takeover); "*" never implies one.
  const applicable = stageMatches(t, ctx.stored_status) && (ctx.stored_status !== t.to || t.from.includes(t.to));
  return {
    id: t.id, from: t.from, to: t.to, trigger: t.trigger, actor_class: t.actor_class,
    allowed: applicable && unmet.length === 0, applicable, unmet, effects: t.effects,
  };
}

/** Enforcement hook for the stores: the first unmet *pipeline-added* gate on
 *  `transitionId`, as an error string, or null. Built-in gates stay enforced
 *  by the store code they describe; pipelines only add. */
export function pipelineGateError(transitionId: string, ctx: LifecycleContext): string | null {
  const { pipeline, pipelineGates } = resolveLifecycle(ctx.policy, ctx.task.type);
  for (const g of pipelineGates[transitionId] ?? []) {
    const u = gateVerdict(g, "pipeline", ctx);
    if (u) return `lifecycle gate not met (${pipeline ?? "default"} pipeline, ${transitionId}): ${u.reason}`;
  }
  return null;
}

/** Does `transitionId` have any pipeline gates for this task's type? Lets the
 *  stores skip building a context on the hot path when no pipeline applies. */
export function hasPipelineGates(policy: Policy, type: string | null | undefined, transitionId: string): boolean {
  return (resolveLifecycle(policy, type).pipelineGates[transitionId] ?? []).length > 0;
}

export interface LifecycleStatus {
  schema_version: number;
  task_id: string;
  type: string;
  pipeline: string | null;
  /** Stored status. */
  stage: string;
  /** Board/display status (open with unfinished blockers shows blocked). */
  display_status: string;
  actor: string | null;
  claim: { agent_id: string; lease_expires: string | null } | null;
  /** Transitions whose source stage matches and every gate passes. */
  next_allowed: string[];
  transitions: TransitionVerdict[];
  /** Unmet gates on the agent-path forward transition (claim or complete). */
  blockers: UnmetGate[];
  required_evidence: { unproven_ac_ids: string[]; dod_missing: string[] };
  side_effects: { effect: string; transition: string; status: "ran" | "failed" | "not_observed" | "untracked"; last_action?: string; at?: string | null }[];
}

/** The queryable lifecycle view: stage, next allowed transitions, unmet gates,
 *  required evidence and side-effect status. */
export function describeLifecycle(ctx: LifecycleContext): LifecycleStatus {
  const { pipeline, definition } = resolveLifecycle(ctx.policy, ctx.task.type);
  const transitions = definition.transitions.map(t => evaluateTransition(t.id, ctx)!);
  const p = proven(ctx);
  const dod = evaluateDoD({
    task: ctx.task, evidence: ctx.evidence, artifacts: ctx.artifacts,
    claimAgent: ctx.task.claim?.agent_id ?? ctx.actor, policy: ctx.policy, rubric: getRubric(repoOf(ctx.task.spec_ref), ctx.policy),
  });
  const forward = ctx.stored_status === "claimed" || ctx.stored_status === "in_review" ? "complete" : "claim";
  const fwd = transitions.find(t => t.id === forward);

  const side_effects: LifecycleStatus["side_effects"] = [];
  const seen = new Set<string>();
  for (const t of transitions) {
    for (const e of t.effects) {
      if (seen.has(e)) continue;
      seen.add(e);
      const actions = EFFECTS[e]?.audit_actions ?? [];
      if (!actions.length) { side_effects.push({ effect: e, transition: t.id, status: "untracked" }); continue; }
      const pool = EFFECTS[e]?.on === "dependents"
        ? (ctx.dependent_events ?? []).filter(x => eventData(x.data)?.blocker_id === ctx.task.id)
        : ctx.events;
      const ev = pool.find(x => actions.includes(x.action));
      side_effects.push(ev
        ? { effect: e, transition: t.id, status: /failed/.test(ev.action) ? "failed" : "ran", last_action: ev.action, at: normalizeTimestamp(ev.created_at) }
        : { effect: e, transition: t.id, status: "not_observed" });
    }
  }

  return {
    schema_version: LIFECYCLE_SCHEMA_VERSION,
    task_id: ctx.task.id,
    type: ctx.task.type || "default",
    pipeline,
    stage: ctx.stored_status,
    display_status: ctx.task.status,
    actor: ctx.actor,
    claim: ctx.task.claim ? { agent_id: ctx.task.claim.agent_id, lease_expires: normalizeTimestamp(ctx.task.claim.lease_expires) } : null,
    next_allowed: transitions.filter(t => t.allowed).map(t => t.id),
    transitions,
    blockers: fwd?.unmet ?? [],
    required_evidence: { unproven_ac_ids: parseAcs(ctx.task.ac_ids).filter(ac => !p.has(ac)), dod_missing: dod.missing },
    side_effects,
  };
}

/** The lifecycle as data for one type (or the built-in default): what
 *  `lifecycle_definition` / `underwright lifecycle --definition` serve. */
export function lifecycleDefinition(policy: Policy, type?: string | null) {
  const { pipeline, definition, pipelineGates } = resolveLifecycle(policy, type);
  return {
    schema_version: LIFECYCLE_SCHEMA_VERSION,
    type: type || "default",
    pipeline,
    stages: definition.stages,
    transitions: definition.transitions.map(t => ({
      ...t,
      pipeline_gates: pipelineGates[t.id] ?? [],
    })),
    gates: { builtin: [...BUILTIN_GATE_IDS], pipeline: [...PIPELINE_GATE_IDS] },
    effects: EFFECTS,
    pipelines: Object.keys(((policy as any).lifecycle?.pipelines ?? {}) as object),
  };
}
