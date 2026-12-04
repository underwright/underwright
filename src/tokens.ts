/**
 * Token-cost prediction at triage (task-6c902a20).
 *
 * When a task is triaged — `estimate`/`type` set at create or via
 * update_task — the store stamps `token_estimate`: predicted total tokens the
 * task will burn end to end. Dispatch consumes it for model selection
 * (policy `model_routing` `min_tokens`/`max_tokens` rules) and the
 * `dispatch.max_task_tokens` budget gate; task detail shows it next to the
 * measured `usage` rollup as the predicted-vs-actual accuracy signal.
 *
 * Two sources, heuristic first:
 *
 *   heuristic — bootstrap table: estimate S/M/L × type factor → midpoint of
 *               the range (S 50-150k, M 150-500k, L 500k-1.5M; docs/review/
 *               groom run cheaper than an implementation of equal effort).
 *   empirical — completed tasks' measured usage (gh-226 job usage rollup)
 *               accumulates into per-(type, estimate) means; once a bucket
 *               has `min_samples` it replaces the heuristic for that bucket.
 *
 * Pure functions only — stores hand in the samples they gathered; no I/O.
 */

/** Token range for one effort tier. */
export interface TokenRange {
  low: number;
  high: number;
}

/** Bootstrap prior per effort estimate (total tokens for the task). */
export const TOKEN_ESTIMATE_BASELINES: Readonly<Record<string, TokenRange>> = {
  S: { low: 50_000, high: 150_000 },
  M: { low: 150_000, high: 500_000 },
  L: { low: 500_000, high: 1_500_000 },
};

/** Per-type cost multiplier on the range midpoint — a review or groom task
 *  of the same effort estimate burns less than an implementation. Types not
 *  listed multiply by 1. */
export const TOKEN_TYPE_FACTORS: Readonly<Record<string, number>> = {
  review: 0.4,
  groom: 0.3,
  triage: 0.3,
  retro: 0.4,
  docs: 0.5,
  architecture: 0.8,
};

/** Resolved `token_estimates` policy block. */
export interface TokenEstimatePolicy {
  enabled: boolean;
  /** estimate (uppercase) → token range; policy entries merge over the base table. */
  table: Record<string, TokenRange>;
  /** type → multiplier on the range midpoint; policy merges over the defaults. */
  type_factors: Record<string, number>;
  /** Same-(type,estimate) completed samples required before the empirical mean wins. */
  min_samples: number;
}

/** One completed task's measured cost. */
export interface CalibrationSample {
  type: string;
  estimate: string;
  total_tokens: number;
}

/** Parse policy `token_estimates`. Absent block = enabled with defaults so
 *  stamping works without configuration; `enabled:false` turns stamping off. */
export function getTokenEstimatePolicy(policy: { token_estimates?: unknown }): TokenEstimatePolicy {
  const raw = policy?.token_estimates;
  const cfg: TokenEstimatePolicy = {
    enabled: true,
    table: { ...TOKEN_ESTIMATE_BASELINES },
    type_factors: { ...TOKEN_TYPE_FACTORS },
    min_samples: 3,
  };
  if (!raw || typeof raw !== "object") return cfg;
  const block = raw as { enabled?: unknown; table?: unknown; type_factors?: unknown; min_samples?: unknown };
  cfg.enabled = block.enabled !== false;
  if (block.table && typeof block.table === "object") {
    for (const [k, v] of Object.entries(block.table as Record<string, { low?: unknown; high?: unknown }>)) {
      const low = Number(v?.low);
      const high = Number(v?.high);
      if (Number.isFinite(low) && Number.isFinite(high) && low > 0 && high >= low) {
        cfg.table[k.toUpperCase()] = { low, high };
      }
    }
  }
  if (block.type_factors && typeof block.type_factors === "object") {
    for (const [k, v] of Object.entries(block.type_factors as Record<string, unknown>)) {
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) cfg.type_factors[k] = n;
    }
  }
  const min = Number(block.min_samples);
  if (Number.isFinite(min) && min >= 1) cfg.min_samples = Math.floor(min);
  return cfg;
}

/**
 * Predict total tokens for a task at triage. The empirical mean of
 * same-(type, estimate) completed-task samples wins once it has
 * `cfg.min_samples`; below that the (estimate range midpoint × type factor)
 * heuristic answers. Returns null when the task carries no known estimate.
 */
export function predictTokens(
  task: { type?: string | null; estimate?: string | null },
  samples: readonly CalibrationSample[] = [],
  cfg: TokenEstimatePolicy,
): { tokens: number; source: "empirical" | "heuristic"; samples: number } | null {
  const est = String(task.estimate ?? "").toUpperCase();
  const range = cfg.table[est];
  if (!est || !range) return null;
  const type = task.type ?? "";
  const matching = samples.filter(
    (s) => s.type === type && s.estimate === est && s.total_tokens > 0,
  );
  if (matching.length >= cfg.min_samples) {
    const mean = Math.round(matching.reduce((a, s) => a + s.total_tokens, 0) / matching.length);
    return { tokens: mean, source: "empirical", samples: matching.length };
  }
  const factor = cfg.type_factors[type] ?? 1;
  const tokens = Math.round(((range.low + range.high) / 2) * factor);
  return { tokens, source: "heuristic", samples: matching.length };
}

/** Predicted-vs-actual for task detail: the stamped estimate against the
 *  measured usage rollup. Null until both sides are known (>0). */
export function tokenAccuracy(
  predicted: number | null | undefined,
  actual: number | null | undefined,
): { predicted: number; actual: number; ratio: number } | null {
  const p = Number(predicted);
  const a = Number(actual);
  if (!Number.isFinite(p) || !Number.isFinite(a) || p <= 0 || a <= 0) return null;
  return { predicted: p, actual: a, ratio: Math.round((a / p) * 100) / 100 };
}
