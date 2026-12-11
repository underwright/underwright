// gh-58: live-fire acceptance runner. Executes a task's declared validators
// (HTTP checks, board-state checks, process checks) against the live system
// and returns pass/fail per ac_id. The store records the results; callers
// never supply the verdict themselves.
import { execFile } from "node:child_process";
import {
  parseAcceptance, type AcceptanceCheckResult, type AcceptanceResult, type AcceptanceSpec, type AcceptanceValidator,
} from "./lifecycle.js";

export interface AcceptanceDeps {
  /** Board lookup for board-state checks. */
  getTask: (id: string) => unknown | Promise<unknown>;
  fetch?: typeof fetch;
  /** Running process command lines; defaults to a fixed `ps` invocation. */
  listProcesses?: () => Promise<string[]>;
}

const DEFAULT_TIMEOUT_MS = 10_000;

export function listProcesses(): Promise<string[]> {
  return new Promise((resolve, reject) => {
    execFile("ps", ["-eo", "args="], { maxBuffer: 8 * 1024 * 1024, timeout: 10_000 }, (err, stdout) => {
      if (err) reject(err);
      else resolve(stdout.split("\n").map(s => s.trim()).filter(Boolean));
    });
  });
}

async function runHttp(v: Extract<AcceptanceValidator, { type: "http" }>, deps: AcceptanceDeps): Promise<AcceptanceCheckResult> {
  const doFetch = deps.fetch ?? fetch;
  const expect = v.expect_status ?? 200;
  const target = `${v.method ?? "GET"} ${v.url}`;
  try {
    const res = await doFetch(v.url, {
      method: v.method ?? "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(v.timeout_ms ?? DEFAULT_TIMEOUT_MS),
    });
    const body = v.body_contains !== undefined && v.method !== "HEAD" ? (await res.text()).slice(0, 1_000_000) : "";
    const statusOk = res.status === expect;
    const bodyOk = v.body_contains === undefined || body.includes(v.body_contains);
    const detail = `status ${res.status} (expected ${expect})` +
      (v.body_contains !== undefined ? `; body ${bodyOk ? "contains" : "missing"} ${JSON.stringify(v.body_contains)}` : "");
    return { type: "http", target, pass: statusOk && bodyOk, detail };
  } catch (e: any) {
    return { type: "http", target, pass: false, detail: `request failed: ${e?.message ?? String(e)}` };
  }
}

async function runBoard(v: Extract<AcceptanceValidator, { type: "board" }>, deps: AcceptanceDeps): Promise<AcceptanceCheckResult> {
  const target = `task ${v.task_id}`;
  const task = await deps.getTask(v.task_id) as { status?: string; claim?: unknown } | null;
  if (!task) return { type: "board", target, pass: false, detail: "task not found" };
  const problems: string[] = [];
  if (v.expect_status !== undefined) {
    const allowed = Array.isArray(v.expect_status) ? v.expect_status : [v.expect_status];
    if (!allowed.includes(String(task.status))) problems.push(`status ${task.status} not in [${allowed.join(", ")}]`);
  }
  if (v.expect_claimed !== undefined && !!task.claim !== v.expect_claimed) {
    problems.push(v.expect_claimed ? "expected a live claim, found none" : "expected no claim, found one");
  }
  return { type: "board", target, pass: problems.length === 0, detail: problems.join("; ") || `status ${task.status}${task.claim ? ", claimed" : ""}` };
}

async function runProcess(v: Extract<AcceptanceValidator, { type: "process" }>, deps: AcceptanceDeps): Promise<AcceptanceCheckResult> {
  const target = `process ~ ${JSON.stringify(v.match)}`;
  try {
    const procs = await (deps.listProcesses ?? listProcesses)();
    const hits = procs.filter(p => p.includes(v.match));
    return { type: "process", target, pass: hits.length > 0, detail: hits.length ? `${hits.length} matching process(es)` : "no matching process" };
  } catch (e: any) {
    return { type: "process", target, pass: false, detail: `process list failed: ${e?.message ?? String(e)}` };
  }
}

export async function runValidator(v: AcceptanceValidator, deps: AcceptanceDeps): Promise<AcceptanceCheckResult> {
  switch (v.type) {
    case "http": return runHttp(v, deps);
    case "board": return runBoard(v, deps);
    case "process": return runProcess(v, deps);
  }
}

/** Run every declared validator for the selected ACs (default: all ACs that
 *  declare validators). An AC passes only when all its validators pass. */
export async function runAcceptance(
  specInput: AcceptanceSpec | string | unknown,
  deps: AcceptanceDeps,
  acIds?: string[],
): Promise<{ results: AcceptanceResult[]; error?: string }> {
  const spec = parseAcceptance(specInput);
  const declared = Object.keys(spec).filter(ac => (spec[ac].validators ?? []).length > 0);
  const selected = acIds?.length ? acIds : declared;
  const undeclared = selected.filter(ac => !declared.includes(ac));
  if (!selected.length) return { results: [], error: "task declares no acceptance validators — set `acceptance` on the task first" };
  if (undeclared.length) return { results: [], error: `no acceptance validators declared for: ${undeclared.join(", ")}` };
  const results: AcceptanceResult[] = [];
  for (const ac of selected) {
    const checks: AcceptanceCheckResult[] = [];
    for (const v of spec[ac].validators) checks.push(await runValidator(v, deps));
    results.push({ ac_id: ac, pass: checks.every(c => c.pass), checks });
  }
  return { results };
}

export function summarizeAcceptance(results: AcceptanceResult[]): string {
  return results.map(r => `${r.pass ? "PASS" : "FAIL"} ${r.ac_id}: ` +
    r.checks.map(c => `${c.pass ? "ok" : "x"} ${c.target} (${c.detail})`).join("; ")).join("\n");
}

/** Store surface the runner needs — kept narrow so the worker path can supply
 *  its own lease-checked task read and recorder. */
export interface AcceptanceStore {
  getTask: (id: string) => unknown | Promise<unknown>;
  recordAcceptance: (taskId: string, agentId: string, results: AcceptanceResult[]) => unknown | Promise<unknown>;
}

/** report_evidence kind=acceptance: load the task's declared validators, run
 *  them against the live system, and record pass/fail per ac_id. */
export async function reportAcceptance(
  store: AcceptanceStore,
  a: { task_id: string; agent_id: string; ac_ids?: string[] },
  deps: Partial<AcceptanceDeps> = {},
): Promise<any> {
  const task = await store.getTask(a.task_id) as { acceptance?: unknown; error?: string } | null;
  if (!task) return { error: `task ${a.task_id} not found` };
  if (task.error) return task;
  const run = await runAcceptance(task.acceptance, { getTask: store.getTask, ...deps }, a.ac_ids);
  if (run.error) return { error: run.error };
  const recorded = await store.recordAcceptance(a.task_id, a.agent_id, run.results) as Record<string, unknown>;
  if (recorded && (recorded as any).error) return recorded;
  return { ...recorded, summary: summarizeAcceptance(run.results) };
}
