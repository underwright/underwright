/** Dependency references accepted on update_task (gh-642). Workers usually know
 *  an issue or PR number rather than the board task id; these forms resolve to
 *  the task sync creates for that GitHub object. */

const GITHUB_URL = /^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/(issues|pull)\/(\d+)(?:[/?#].*)?$/i;
const REPO_REF = /^([\w.-]+\/[\w.-]+)#(\d+)$/;
const NUMBER_REF = /^#?(\d+)$/;

const slug = (repo: string) => (repo.split("/").pop() ?? repo).toLowerCase().replace(/[^\w-]/g, "");

/** Candidate task ids for one human-facing dependency reference, most likely
 *  first. Exact task ids are always the first candidate. */
export function dependencyRefCandidates(ref: string): string[] {
  const trimmed = ref.trim();
  const candidates = [trimmed];
  const push = (...ids: string[]) => candidates.push(...ids.filter(id => !candidates.includes(id)));

  const bare = trimmed.match(NUMBER_REF);
  if (bare) {
    push(`gh-${bare[1]}`, `pr-${bare[1]}`);
    return candidates;
  }

  const url = trimmed.match(GITHUB_URL);
  if (url) {
    const [, , repoName, kind, num] = url;
    if (kind.toLowerCase() === "pull") push(`pr-${num}`);
    else push(`gh-${slug(repoName)}-${num}`, `gh-${num}`);
    return candidates;
  }

  const repoRef = trimmed.match(REPO_REF);
  if (repoRef) {
    const [, repo, num] = repoRef;
    push(`gh-${slug(repo)}-${num}`, `gh-${num}`, `pr-${num}`);
    return candidates;
  }

  const prRef = trimmed.match(/^pr-(\d+)$/i);
  if (prRef) push(`pr-${prRef[1]}`);
  const ghRef = trimmed.match(/^gh-(\d+)$/i);
  if (ghRef) push(`gh-${ghRef[1]}`);
  return candidates;
}
