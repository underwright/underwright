import { AsyncLocalStorage } from "node:async_hooks";
import { telemetry } from "./telemetry.js";

/** gh-737: Postgres resilience primitives shared by the PG store and the
 *  control-plane loops.
 *
 *  - Operation tagging: background loops and request paths run inside
 *    withPgOperation("syncIssues" | "sweep" | "dispatch" | "worker-write"…)
 *    so pg.query_error telemetry names the caller instead of `BEGIN`.
 *  - Transient classification: 40P01 (deadlock) and 40001 (serialization
 *    failure) are retryable — the server already rolled the transaction back.
 *  - Canonical table-lock order: every explicit LOCK TABLE goes through
 *    lockTablesSql so two transactions never take the same tables in a
 *    different order (the node_workers ↔ task_dependencies inversion). */

const opStore = new AsyncLocalStorage<string>();

export function withPgOperation<T>(op: string, fn: () => T): T {
  const outer = opStore.getStore();
  return opStore.run(outer && outer !== op ? `${outer}/${op}` : op, fn);
}

export function currentPgOperation(): string | undefined {
  return opStore.getStore();
}

export const TRANSIENT_PG_CODES = new Set(["40P01", "40001"]);

export function isTransientPgError(error: unknown): boolean {
  return TRANSIENT_PG_CODES.has(String((error as { code?: unknown } | null)?.code ?? ""));
}

/** First PgStore method on the call stack that is not transaction plumbing —
 *  captured synchronously when a transaction or query starts. */
const PLUMBING = new Set(["nodeTransaction", "dependencyTransaction", "atomic", "nodeQuery", "log"]);
export function pgCallerFromStack(stack = new Error().stack ?? ""): string | undefined {
  for (const m of stack.matchAll(/at (?:async )?PgStore\.(?:<computed> \[as )?([A-Za-z0-9_$]+)/g)) {
    if (!PLUMBING.has(m[1])) return m[1];
  }
  return undefined;
}

/** `syncIssues/renameTask`-style label: loop/request op plus store method. */
export function pgOperationLabel(caller = pgCallerFromStack()): string {
  const op = currentPgOperation();
  return [op, caller].filter(Boolean).join("/") || "unknown";
}

/** Tables the store locks explicitly, in the one order every transaction
 *  must acquire them. node_* tables precede task_dependencies because node
 *  transactions write worker rows and then dependency rows (worker
 *  update_task); renameTask and dependency edits must follow the same order.
 *  jobs comes last: node and dependency transactions may write job rows
 *  after their earlier locks, while jobs-locking sweeps touch none of the
 *  tables before it. */
export const PG_LOCK_ORDER = ["node_enrollments", "nodes", "node_tokens", "node_workers", "node_rate_limits", "task_dependencies", "jobs"] as const;
export type PgLockTable = typeof PG_LOCK_ORDER[number];

export function lockTablesSql(tables: readonly PgLockTable[], mode = "SHARE ROW EXCLUSIVE"): string {
  const ordered = PG_LOCK_ORDER.filter(t => tables.includes(t));
  if (!ordered.length) throw new Error("lockTablesSql: no tables");
  return `LOCK TABLE ${ordered.join(", ")} IN ${mode} MODE`;
}

export const PG_TX_MAX_ATTEMPTS = Math.max(1, Number(process.env.UW_PG_TX_ATTEMPTS ?? 4) || 4);
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** Run a whole transaction, re-running it on 40P01/40001 with jittered
 *  backoff. Safe because Postgres has already rolled the failed attempt back;
 *  the callback is re-executed from scratch. Other errors propagate at once. */
export async function retryTransient<T>(run: () => Promise<T>, label: string, attempts = PG_TX_MAX_ATTEMPTS, baseMs = 25): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      if (!isTransientPgError(error) || attempt >= attempts) throw error;
      const code = (error as { code?: string }).code;
      try {
        console.error(`[underwright] pg transient ${code} in ${label}; retry ${attempt}/${attempts - 1}`);
        telemetry().event("pg.tx_retry", { code, op: label, attempt });
      } catch { /* logging must never break the retry path */ }
      await sleep(baseMs * 2 ** (attempt - 1) + Math.floor(Math.random() * baseMs));
    }
  }
}

/** Process-level backstop for the control plane: a transient PG rejection
 *  that escaped every handler is logged with its operation and swallowed
 *  instead of killing the leader. Anything else keeps Node's fail-fast
 *  behaviour (re-thrown as an uncaught exception). Idempotent. */
let guardInstalled = false;
export function installPgRejectionGuard(proc: Pick<NodeJS.Process, "on"> = process): void {
  if (guardInstalled && proc === process) return;
  if (proc === process) guardInstalled = true;
  proc.on("unhandledRejection", (reason: unknown) => {
    if (!isTransientPgError(reason)) throw reason;
    const op = (reason as { uwOp?: string }).uwOp ?? "unknown";
    try {
      console.error(`[underwright] unhandled transient pg rejection (${(reason as any).code}) in ${op} — process kept alive: ${(reason as Error)?.message ?? reason}`);
      telemetry().event("pg.unhandled_transient", { code: (reason as any).code, op });
    } catch { /* never throw from the guard for transient errors */ }
  });
}
