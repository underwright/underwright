import type { IStore } from "./istore.js";
import { getGithubSyncPolicy, loadPolicy, type Policy } from "./policy.js";
import { telemetry } from "./telemetry.js";

export const GITHUB_SYNC_ACTOR = "github-sync";

export type SyncIssuesResult = {
  imported?: number;
  skipped?: number;
  closed_tasks?: unknown[];
  closed_issues?: unknown[];
};

export type SyncIssues = (
  store: IStore,
  repo: string,
  actor?: string,
) => Promise<SyncIssuesResult> | SyncIssuesResult;

export type GithubSyncSchedulerOptions = {
  policy?: Policy;
  onError?: (error: unknown) => void;
};

const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);
const MAX_TIMER_MS = 2_147_483_647;

export function startGithubSyncScheduler(
  store: IStore,
  syncIssues: SyncIssues,
  options: GithubSyncSchedulerOptions = {},
) {
  const { enabled, repos, interval_minutes } = getGithubSyncPolicy(options.policy ?? loadPolicy());
  if (!enabled) return async () => {};

  const onError = options.onError ?? (error => console.error("[underwright] github sync failed:", error));
  const intervalMs = Math.min(interval_minutes * 60_000, MAX_TIMER_MS);
  telemetry().event("github_sync_scheduler", {
    status: "started",
    repos: repos.join(","),
    interval_minutes,
  });

  let stopped = false;
  let running = false;
  let pending = Promise.resolve();

  const record = async (repo: string, action: string, data: Record<string, unknown>) => {
    try {
      await store.log("github_sync", repo, action, GITHUB_SYNC_ACTOR, data);
    } catch (error) {
      onError(new Error(`github sync audit log failed for ${repo}: ${errorMessage(error)}`));
    }
  };

  const tick = () => {
    if (stopped || running) return;
    running = true;
    pending = (async () => {
      try {
        for (const repo of repos) {
          const started = Date.now();
          const span = telemetry().span("github_sync", { repo, "automation.component": "github-sync" });
          try {
            const result = await syncIssues(store, repo, GITHUB_SYNC_ACTOR);
            const duration_ms = Date.now() - started;
            const imported = typeof result?.imported === "number" ? result.imported : 0;
            await record(repo, "sync_completed", { repo, imported, duration_ms, result });
            span.end("ok", undefined, { repo, status: "ok", imported, duration_ms });
            telemetry().metric("automation.duration_ms", duration_ms, { "automation.component": "github-sync", repo, status: "ok" });
          } catch (error) {
            const duration_ms = Date.now() - started;
            const detail = errorMessage(error);
            await record(repo, "sync_failed", { repo, error: detail, duration_ms });
            span.end("error", error, { repo, status: "error", error: detail, error_class: error instanceof Error ? error.constructor.name : "Error", duration_ms });
            telemetry().metric("automation.duration_ms", duration_ms, { "automation.component": "github-sync", repo, status: "error" });
            onError(error);
          }
        }
      } finally {
        running = false;
      }
    })();
  };

  const timer = setInterval(tick, intervalMs);
  timer.unref();
  tick();

  return async () => {
    stopped = true;
    clearInterval(timer);
    await pending;
  };
}
