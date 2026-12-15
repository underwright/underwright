// gh-558 harvest path: a control-plane sweep over recently completed jobs.
// For each done agent/node job it resolves the job's commit (UW-RESULT
// head=, branch=, else uw/<task_id>) in the control plane's repo, diffs it
// against its merge-base with main, and hands new/changed helper-shaped files
// (scripts/**, utils/**, helpers/**, validators) to store.harvestHelpers,
// which registers them as `candidate` helpers with content-hash dedupe.
// No human prompting: serveHttp starts this loop with the other sweeps.
import { execFileSync } from "node:child_process";
import type { IStore } from "./istore.js";
import { parseUwResult } from "./node-hooks.js";
import { isHelperCandidatePath, MAX_HELPER_BYTES, type HarvestFile } from "./helper-library.js";

export type HarvestStore = Pick<IStore, "harvestHelpers" | "recentFinishedJobs">;
export interface HarvestJob { id: string; task_id?: string | null; agent_id?: string | null; result?: string | null }

const git = (cwd: string, args: string[], maxBuffer = 4 * 1024 * 1024) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer });

const commitOf = (repo: string, ref: string): string | null => {
  if (!ref || ref.startsWith("-")) return null;
  try { return git(repo, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).trim() || null; } catch { return null; }
};

export function isGitRepo(dir: string): boolean {
  try { return git(dir, ["rev-parse", "--is-inside-work-tree"]).trim() === "true"; } catch { return false; }
}

/** Resolve the commit a job produced, or null when it is not in this repo. */
export function resolveJobHead(repo: string, job: HarvestJob): string | null {
  const uw = parseUwResult(job.result ?? "") ?? {};
  const refs = [uw.head, uw.branch, job.task_id ? `uw/${job.task_id}` : undefined]
    .filter((r): r is string => !!r && r !== "none");
  for (const r of refs) { const c = commitOf(repo, r); if (c) return c; }
  return null;
}

/** Changed helper-candidate files of `head` relative to its merge-base with
 *  the main line (origin/main, else main). */
export function changedHelperFiles(repo: string, head: string, baseRefs = ["origin/main", "main"]): HarvestFile[] {
  let base: string | null = null;
  for (const b of baseRefs) {
    const c = commitOf(repo, b);
    if (!c) continue;
    try { base = git(repo, ["merge-base", c, head]).trim(); break; } catch { /* unrelated histories */ }
  }
  if (!base || base === head) return [];
  const names = git(repo, ["diff", "--name-only", "--diff-filter=AM", "-z", base, head]).split("\0").filter(Boolean);
  const out: HarvestFile[] = [];
  for (const path of names.filter(isHelperCandidatePath)) {
    try {
      const size = Number(git(repo, ["cat-file", "-s", `${head}:${path}`]).trim());
      if (!(size > 0) || size > MAX_HELPER_BYTES) continue;
      out.push({ path, content: git(repo, ["show", `${head}:${path}`]) });
    } catch { /* vanished or unreadable — skip */ }
  }
  return out;
}

/** Harvest one completed job. Returns the store's proposal or a skip note. */
export async function harvestJob(store: Pick<IStore, "harvestHelpers">, repo: string, job: HarvestJob) {
  const head = resolveJobHead(repo, job);
  if (!head) return { job_id: job.id, skipped: "job commit not found in repo" };
  const files = changedHelperFiles(repo, head);
  if (!files.length) return { job_id: job.id, head, proposed: [], duplicates: [], skipped: [] };
  const r = await store.harvestHelpers({ agent_id: job.agent_id || "harvester", job_id: job.id, task_id: job.task_id ?? undefined, files });
  return { ...r, head };
}

/** One pass over done jobs finished since `sinceIso`. */
export async function sweepHelperHarvest(store: HarvestStore, repo: string, sinceIso: string, seen?: Set<string>) {
  const results: any[] = [];
  for (const job of await store.recentFinishedJobs(sinceIso, 100)) {
    if (seen?.has(job.id)) continue;
    results.push(await harvestJob(store, repo, job));
    seen?.add(job.id);
  }
  return results;
}

/** Control-plane loop: first pass after `delayMs`, then every `intervalMs`,
 *  looking back `lookbackMs` on the first pass. Disabled with
 *  UNDERWRIGHT_HELPER_HARVEST=0 or when `repo` is not a git work tree. */
export function startHelperHarvest(
  store: HarvestStore,
  opts: { repo?: string; intervalMs?: number; delayMs?: number; lookbackMs?: number } = {},
  onError: (e: unknown) => void = e => console.error("[underwright] helper harvest failed:", e),
) {
  const repo = opts.repo ?? process.env.UNDERWRIGHT_HELPER_HARVEST_REPO ?? process.cwd();
  if (process.env.UNDERWRIGHT_HELPER_HARVEST === "0" || !isGitRepo(repo)) return async () => {};
  const intervalMs = opts.intervalMs ?? 10 * 60_000;
  let since = new Date(Date.now() - (opts.lookbackMs ?? 24 * 3600_000)).toISOString();
  const seen = new Set<string>();
  let stopped = false; let running = false; let pending: Promise<void> = Promise.resolve();
  const tick = () => {
    if (stopped || running) return;
    running = true;
    const started = new Date(Date.now() - 60_000).toISOString(); // overlap: late finishers
    pending = (async () => {
      try { await sweepHelperHarvest(store, repo, since, seen); since = started; }
      catch (e) { onError(e); }
      finally { running = false; if (seen.size > 5000) seen.clear(); }
    })();
  };
  const first = setTimeout(tick, opts.delayMs ?? 30_000); first.unref();
  const timer = setInterval(tick, intervalMs); timer.unref();
  return async () => { stopped = true; clearTimeout(first); clearInterval(timer); await pending; };
}
