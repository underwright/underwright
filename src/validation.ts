/**
 * gh-150 validation queue: executable Definition-of-Done checks run by the
 * node runner, not by agents.
 *
 * A task carries a validation spec (the implementer authors it; it is part of
 * the deliverable). A `validate` node job checks the task branch out in a
 * fresh worktree, runs the spec through a node-approved validator executable
 * and reports exit code + ref + commit. The control plane classifies the exit
 * code into a verdict and drives the task: green completes it, red re-queues
 * it to the implementer (or escalates per policy).
 *
 * Trust: verdicts land in `validation_runs`, which only the node finish path
 * writes. Agents cannot report a validation — `report_evidence` text never
 * satisfies the gate.
 *
 * Verdict convention (exit-code contract):
 *   0 → pass   (verify must see this)
 *   1 → fail   (assertions failed; the expected red at baseline)
 *   anything else, timeout, denial → error (harness/environment problem)
 *
 * This module is pure (no DB) so both stores share one rule.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import type { Policy } from "./policy.js";

export const VALIDATION_PHASES = ["baseline", "verify"] as const;
export type ValidationPhase = (typeof VALIDATION_PHASES)[number];
export type ValidationVerdict = "pass" | "fail" | "error";

const id = z.string().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/);
const gitRef = z.string().min(1).max(200).regex(/^[A-Za-z0-9_./-]+$/).refine(r => !r.includes("..") && !r.startsWith("-"), "invalid git ref");

/** Executable spec. `validator` names an executable the NODE operator approved
 *  (ExecutorConfig.validators) — the control plane never ships executables,
 *  only ids and arguments, same rule as run-script. */
export const validationRunSpecSchema = z.object({
  version: z.literal(1).default(1),
  validator: id,
  args: z.array(z.string().max(4096)).max(64).default([]),
  cwd: z.string().max(512).default("."),
  /** Branch/ref to verify. Default `uw/<task_id>`. */
  ref: gitRef.optional(),
  /** Ref the baseline phase runs against. Default from policy (main). */
  base_ref: gitRef.optional(),
  timeout_seconds: z.number().int().min(1).max(3600).optional(),
}).strict();

/** Explicit, auditable waiver for non-code tasks. Absence is not a waiver. */
export const validationWaiverSchema = z.object({
  none: z.literal(true),
  reason: z.string().min(1).max(500),
}).strict();

export const validationSpecSchema = z.union([validationWaiverSchema, validationRunSpecSchema]);
export type ValidationRunSpec = z.output<typeof validationRunSpecSchema>;
export type ValidationWaiver = z.output<typeof validationWaiverSchema>;
export type ValidationSpec = ValidationRunSpec | ValidationWaiver;

export const isWaiver = (s: ValidationSpec | null | undefined): s is ValidationWaiver =>
  !!s && (s as ValidationWaiver).none === true;

/** Parse a stored/submitted spec. Accepts an object or its JSON text. */
export function parseValidationSpec(raw: unknown): { spec: ValidationSpec } | { error: string } {
  let value = raw;
  if (typeof raw === "string") {
    if (!raw.trim()) return { error: "validation spec is empty" };
    try { value = JSON.parse(raw); } catch { return { error: "validation spec is not valid JSON" }; }
  }
  const parsed = validationSpecSchema.safeParse(value);
  if (!parsed.success) return { error: `invalid validation spec: ${parsed.error.issues.map(i => `${i.path.join(".") || "spec"}: ${i.message}`).join("; ")}` };
  return { spec: parsed.data };
}

/** Stored column → spec, or null when unset/corrupt. */
export function storedValidation(raw: unknown): ValidationSpec | null {
  if (raw == null || raw === "") return null;
  const r = parseValidationSpec(raw);
  return "spec" in r ? r.spec : null;
}

/** Stable identity of a spec: a verdict only counts for the spec it ran. */
export function validationSpecHash(spec: ValidationSpec): string {
  const canon = (v: unknown): unknown => Array.isArray(v) ? v.map(canon)
    : v && typeof v === "object" ? Object.fromEntries(Object.keys(v as object).sort().map(k => [k, canon((v as any)[k])]))
    : v;
  return createHash("sha256").update(JSON.stringify(canon(spec))).digest("hex").slice(0, 16);
}

/** The exit-code contract. */
export function classifyExit(exitCode: number | null | undefined, timedOut = false): ValidationVerdict {
  if (timedOut || exitCode == null) return "error";
  if (exitCode === 0) return "pass";
  if (exitCode === 1) return "fail";
  return "error";
}

/** What a phase needs to accept a verdict. Baseline must be red-by-assertion:
 *  an erroring script is broken, a passing one tests nothing new. */
export function phaseAccepts(phase: ValidationPhase, verdict: ValidationVerdict): boolean {
  return phase === "verify" ? verdict === "pass" : verdict === "fail";
}

export interface ValidationPolicy {
  /** Master switch. Off → no gate, no validate jobs (pre-gh-150 behaviour). */
  enabled: boolean;
  /** Task types that must carry a spec (or an explicit `none` waiver). */
  require_types: string[];
  /** Default per-run timeout (spec timeout_seconds wins when lower). */
  timeout_seconds: number;
  /** Node eligibility: when non-empty, validate jobs only route to these node ids. */
  nodes: string[];
  /** Harness exclusion: a node whose attested harness set contains any of
   *  these is ineligible to validate (e.g. keep validation off agent hosts). */
  exclude_harness_nodes: string[];
  /** Red verify → requeue to the implementer, or escalate to the human. */
  on_fail: "requeue" | "escalate";
  /** Failed verify runs (since the spec/claim cycle began) before escalation. */
  max_failures: number;
  /** Default baseline ref. */
  base_ref: string;
}

export function getValidationPolicy(policy: Policy): ValidationPolicy {
  const v = (policy as any).validation;
  const strings = (x: unknown) => Array.isArray(x) ? x.filter((s): s is string => typeof s === "string") : [];
  if (!v || typeof v !== "object") {
    return { enabled: false, require_types: [], timeout_seconds: 900, nodes: [], exclude_harness_nodes: [], on_fail: "requeue", max_failures: 3, base_ref: "main" };
  }
  const timeout = Number(v.timeout_seconds);
  const maxFailures = Number(v.max_failures);
  return {
    enabled: v.enabled !== false,
    require_types: Array.isArray(v.require_types) ? strings(v.require_types) : ["feature", "bug", "tdd"],
    timeout_seconds: Number.isInteger(timeout) && timeout >= 1 && timeout <= 3600 ? timeout : 900,
    nodes: strings(v.nodes),
    exclude_harness_nodes: strings(v.exclude_harness_nodes),
    on_fail: v.on_fail === "escalate" ? "escalate" : "requeue",
    max_failures: Number.isInteger(maxFailures) && maxFailures >= 1 ? maxFailures : 3,
    base_ref: typeof v.base_ref === "string" && gitRef.safeParse(v.base_ref).success ? v.base_ref : "main",
  };
}

/** Is a node (by id + attested capabilities) allowed to run validate jobs? */
export function validatorNodeEligible(vp: ValidationPolicy, nodeId: string, capabilitiesJson?: string | null): boolean {
  if (vp.nodes.length && !vp.nodes.includes(nodeId)) return false;
  if (vp.exclude_harness_nodes.length) {
    try {
      const caps = JSON.parse(capabilitiesJson || "{}");
      const installed = (caps.harnesses ?? []).filter((h: any) => h?.installed).map((h: any) => h.id);
      if (installed.some((h: string) => vp.exclude_harness_nodes.includes(h))) return false;
    } catch { return false; }
  }
  return true;
}

/** Actors that drive completion mechanically — never an implementer to re-queue to. */
export const VALIDATION_SYSTEM_ACTORS = new Set(["sweeper", "validator", "human", "admin"]);

export const defaultValidationRef = (taskId: string) => `uw/${taskId}`.replace(/[^\w/-]/g, "-");

/** Build the node_spec for a validate job. */
export function buildValidateSpec(args: {
  task_id: string; spec: ValidationRunSpec; phase: ValidationPhase;
  workspace_id: string; policy: ValidationPolicy;
}) {
  const { spec, phase, policy } = args;
  const ref = phase === "baseline" ? (spec.base_ref ?? policy.base_ref) : (spec.ref ?? defaultValidationRef(args.task_id));
  return {
    version: 1 as const,
    kind: "validate" as const,
    workspace_id: args.workspace_id,
    timeout_seconds: Math.min(spec.timeout_seconds ?? policy.timeout_seconds, policy.timeout_seconds),
    payload: {
      workspace_id: args.workspace_id,
      validator: spec.validator,
      args: spec.args,
      cwd: spec.cwd,
      ref,
      phase,
    },
  };
}

/** Node-reported outcome → normalized run record. Metadata the daemon could
 *  not produce (old daemon, denial, crash) is an `error`, never a pass. */
export function runFromNodeResult(status: "done" | "failed", metadata: unknown) {
  const v = (metadata && typeof metadata === "object" ? (metadata as any).validation : undefined) ?? {};
  const exit = Number.isInteger(v.exit_code) ? Number(v.exit_code) : null;
  const verdict = classifyExit(exit, v.timed_out === true);
  // A runner that says "failed" while claiming exit 0 is not trusted as green.
  const safe: ValidationVerdict = verdict === "pass" && status !== "done" ? "error" : verdict;
  return {
    exit_code: exit,
    verdict: safe,
    ref: typeof v.ref === "string" ? v.ref.slice(0, 200) : "",
    commit: typeof v.commit === "string" && /^[a-f0-9]{7,64}$/.test(v.commit) ? v.commit : "",
    phase: (VALIDATION_PHASES as readonly string[]).includes(v.phase) ? v.phase as ValidationPhase : null,
  };
}

/** Completion gate decision. Pure: the store supplies the facts. */
export type GateDecision =
  | { action: "complete" }
  | { action: "refuse"; error: string }
  | { action: "pending"; reason: string };

export function validationGate(args: {
  policy: ValidationPolicy;
  task: { type: string; validation?: unknown };
  /** Latest non-stale verify run for the task's current spec, if any. */
  latestVerify?: { verdict: string } | null;
}): GateDecision {
  const { policy, task } = args;
  if (!policy.enabled) return { action: "complete" };
  const spec = storedValidation(task.validation);
  if (!spec) {
    if (policy.require_types.includes(task.type)) {
      return {
        action: "refuse",
        error: `validation spec required for ${task.type} tasks: call set_validation with an executable spec (validator + args), or {"none":true,"reason":"..."} for non-code work`,
      };
    }
    return { action: "complete" };
  }
  if (isWaiver(spec)) return { action: "complete" };
  if (args.latestVerify?.verdict === "pass") return { action: "complete" };
  return {
    action: "pending",
    reason: args.latestVerify ? `last verify verdict: ${args.latestVerify.verdict}` : "awaiting node validation",
  };
}

/** Human-readable verdict body for artifacts/messages. */
export function verdictReport(run: { phase: string; verdict: string; exit_code: number | null; ref: string; commit: string; job_id: string; node_id: string; output: string }) {
  const tail = run.output.length > 4000 ? "…" + run.output.slice(-4000) : run.output;
  return [
    `phase: ${run.phase}`,
    `verdict: ${run.verdict}`,
    `exit_code: ${run.exit_code ?? "none"}`,
    `ref: ${run.ref || "?"} @ ${run.commit || "?"}`,
    `job: ${run.job_id} on node ${run.node_id}`,
    "",
    "output (tail):",
    tail,
  ].join("\n");
}
