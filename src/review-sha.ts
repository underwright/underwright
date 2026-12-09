// gh-543: binding review evidence to the commit it covered.
// Shared by the MCP tool surface, the worker scope, and the automerge gate.

export const HEAD_SHA_RE = /^[0-9a-f]{7,40}$/i;

/** The commit a review covered. Agents record `head_sha: <sha>` in evidence
 *  output (report_evidence's `head_sha` field writes that line); GitHub
 *  pull_request_review webhooks record `commit <sha>`. */
export function reviewedHeadSha(e: { output?: string | null; command?: string | null }): string | null {
  const text = `${e.output ?? ""}\n${e.command ?? ""}`;
  const m = text.match(/\b(?:head_sha|commit)[:= ]\s*([0-9a-f]{7,40})\b/i);
  return m ? m[1].toLowerCase() : null;
}

/** Abbreviated SHAs (≥7 chars) match the full head by prefix. */
export function shaMatches(reviewed: string | null, head: string | null): boolean {
  if (!reviewed || !head || reviewed.length < 7) return false;
  const a = reviewed.toLowerCase();
  const b = head.toLowerCase();
  return b.startsWith(a) || a.startsWith(b);
}

/** Fold an optional `head_sha` argument into the evidence output as a
 *  `head_sha: <sha>` line — no schema column needed on either backend. */
export function foldHeadSha<T extends { output?: string; head_sha?: string }>(args: T): Omit<T, "head_sha"> {
  const { head_sha, ...rest } = args;
  if (!head_sha || !HEAD_SHA_RE.test(head_sha)) return rest;
  const line = `head_sha: ${head_sha.toLowerCase()}`;
  return { ...rest, output: rest.output ? `${line}\n${rest.output}` : line } as Omit<T, "head_sha">;
}
