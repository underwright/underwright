import { getGithubSyncPolicy, loadPolicy, type Policy } from "./policy.js";
import { repoFromSpecRef } from "./node-dispatch.js";
import type { IStore } from "./istore.js";

// gh-321: shared task-id namespacing for GitHub issue sync + webhook intake.
// Bare `gh-N` belongs to the primary repo; every other repo's issues live
// under `gh-<repo-slug>-N` so two repos never fight over ids. Lives outside
// github.ts because the adapter may only be imported by cli.ts.

/** Repo-name slug for namespaced task ids ("underwright/kraftina" -> "kraftina"). */
export function repoSlugOf(repo: string): string {
  return (repo.split("/").pop() ?? repo).toLowerCase().replace(/[^\w-]/g, "");
}

/** Task id for a synced issue — bare `gh-N` on the primary repo,
 *  `gh-<repo-slug>-N` on every other repo. */
export function githubTaskId(repo: string, issueNumber: number, primaryRepo: string): string {
  return repo === primaryRepo ? `gh-${issueNumber}` : `gh-${repoSlugOf(repo)}-${issueNumber}`;
}

/** Which repo owns bare `gh-N` ids. Policy `github_sync.primary_repo` wins,
 *  else the first `github_sync.repos` entry, else the repo that existing bare
 *  `gh-*` tasks' spec_refs point at (first-synced wins), else the repo being
 *  synced right now (an empty board keeps legacy bare ids). */
export async function githubPrimaryRepo(store: IStore, repo: string, policy?: Policy): Promise<string> {
  const sync = getGithubSyncPolicy(policy ?? loadPolicy());
  if (sync.primary_repo) return sync.primary_repo;
  if (sync.repos.length) return sync.repos[0];
  const counts = new Map<string, number>();
  for (const task of await store.listTasks()) {
    if (!/^gh-\d+$/.test(task.id)) continue;
    const r = repoFromSpecRef(task.spec_ref);
    if (r) counts.set(r, (counts.get(r) ?? 0) + 1);
  }
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
  return top ? top[0] : repo;
}
