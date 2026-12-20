// gh-727: `gh` CLI field compatibility. Older `gh` releases (e.g. Ubuntu's
// 2.4.0) reject `--json headRefOid` with `Unknown JSON field: "headRefOid"`,
// which used to fail an entire PR sync pass. These helpers retry without the
// field and resolve a PR's head SHA lazily through paths old `gh` supports.
// A head SHA that cannot be resolved is returned as null so callers fail
// closed (no exact-head review match, no merge) instead of guessing.

export type GhJsonRunner = (cmd: string, input?: string) => any;

export const HEAD_REF_OID = "headRefOid";
const FULL_SHA_RE = /^[0-9a-f]{40}$/i;

/** Runners observed to reject `headRefOid`. Keyed by runner identity so the
 *  rejected probe is paid once per runner (per pass for a caching runner,
 *  once per process for the default runner) — not once per command. */
const headRefOidUnsupported = new WeakSet<object>();

export function isUnknownJsonFieldError(error: unknown, field: string): boolean {
  const msg = error instanceof Error ? `${error.message}\n${(error as any).stderr ?? ""}` : String(error);
  return new RegExp(`Unknown JSON field:?\\s*"?${field}"?`, "i").test(msg);
}

/** True once this runner has rejected `headRefOid`. */
export function runnerLacksHeadRefOid(runner: GhJsonRunner): boolean {
  return headRefOidUnsupported.has(runner);
}

/** Run `<prefix> --json <fields>`. When `fields` includes `headRefOid` and the
 *  runner's `gh` rejects it, retry once without it. Result rows then carry no
 *  `headRefOid`; callers that need the head must use `resolvePrHeadSha`. Any
 *  other failure propagates unchanged. */
export async function ghJsonWithOptionalHead(
  runner: GhJsonRunner,
  prefix: string,
  fields: string[]
): Promise<{ result: any; headRefOidSupported: boolean }> {
  const without = fields.filter((f) => f !== HEAD_REF_OID);
  if (without.length === fields.length) {
    return { result: await runner(`${prefix} --json ${fields.join(",")}`), headRefOidSupported: true };
  }
  if (!headRefOidUnsupported.has(runner)) {
    try {
      return { result: await runner(`${prefix} --json ${fields.join(",")}`), headRefOidSupported: true };
    } catch (error) {
      if (!isUnknownJsonFieldError(error, HEAD_REF_OID)) throw error;
      headRefOidUnsupported.add(runner);
    }
  }
  return { result: await runner(`${prefix} --json ${without.join(",")}`), headRefOidSupported: false };
}

/** Resolve a PR's exact head commit. Order: `gh pr view --json headRefOid`
 *  (skipped once the runner is known not to support it), then the REST API
 *  `pulls/<n>` `.head.sha`, then the last entry of `gh pr view --json commits`.
 *  Only a full 40-hex SHA is trusted; anything else yields null. */
export async function resolvePrHeadSha(
  runner: GhJsonRunner,
  repo: string,
  prNumber: number
): Promise<{ sha: string | null; source: string | null; errors: string[] }> {
  const errors: string[] = [];
  const valid = (v: unknown): string | null => {
    const s = typeof v === "string" ? v.trim() : "";
    return FULL_SHA_RE.test(s) ? s.toLowerCase() : null;
  };

  if (!headRefOidUnsupported.has(runner)) {
    try {
      const view = await runner(`pr view ${prNumber} --repo ${repo} --json ${HEAD_REF_OID}`);
      const sha = valid(view?.headRefOid);
      if (sha) return { sha, source: "pr-view-headRefOid", errors };
      errors.push("pr-view-headRefOid: no valid sha");
    } catch (error) {
      if (isUnknownJsonFieldError(error, HEAD_REF_OID)) headRefOidUnsupported.add(runner);
      errors.push(`pr-view-headRefOid: ${error instanceof Error ? error.message.split("\n").pop() : String(error)}`);
    }
  }

  try {
    const out = await runner(`api repos/${repo}/pulls/${prNumber} --jq .head.sha`);
    const sha = valid(typeof out === "string" ? out : out?.head?.sha);
    if (sha) return { sha, source: "api-pulls-head", errors };
    errors.push("api-pulls-head: no valid sha");
  } catch (error) {
    errors.push(`api-pulls-head: ${error instanceof Error ? error.message.split("\n").pop() : String(error)}`);
  }

  try {
    const view = await runner(`pr view ${prNumber} --repo ${repo} --json commits`);
    const commits = Array.isArray(view?.commits) ? view.commits : [];
    const sha = valid(commits[commits.length - 1]?.oid);
    if (sha) return { sha, source: "pr-view-commits", errors };
    errors.push("pr-view-commits: no valid sha");
  } catch (error) {
    errors.push(`pr-view-commits: ${error instanceof Error ? error.message.split("\n").pop() : String(error)}`);
  }

  return { sha: null, source: null, errors };
}
