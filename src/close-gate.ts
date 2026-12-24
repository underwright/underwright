// gh-725: decide issue closure/labeling from GitHub delivery state, never
// from board state alone. The runner is injectable so the decision logic is
// testable offline; production callers pass the same `gh` runner used by sync.

import { ghJsonWithOptionalHead } from "./gh-compat.js";

export type CloseGateRunner = (cmd: string, input?: string) => any;

export type CloseGateReason =
  | "no_pr"
  | "pr_open"
  | "pr_closed_unmerged"
  | "not_on_base"
  | "merged_on_base"
  | "policy_never";

export type CloseGatePr = {
  number: number;
  title?: string;
  body?: string;
  url?: string;
  state?: string;
  labels?: { name: string }[];
  headRefName?: string;
  headRefOid?: string;
  baseRefName?: string;
  mergedAt?: string | null;
  mergeCommit?: { oid?: string } | null;
};

export type CloseGateCandidate = CloseGatePr & {
  /** Strong means branch/fix-intent evidence that this PR was meant to deliver
   *  the issue. A mere cross-reference or mention stays weak and can block
   *  conservatively, but can never prove delivery by itself. */
  strong: boolean;
  sources: string[];
  compareStatus?: string;
  compareError?: string;
};

export type CloseGateVerdict = {
  eligible: boolean;
  reason: CloseGateReason;
  pr?: number;
  sha?: string;
  url?: string;
  base?: string;
  compare?: string;
  evidenceCommentPresent?: boolean;
  candidates: {
    number: number;
    state: string;
    strong: boolean;
    baseRefName?: string;
    mergedAt?: string | null;
    sha?: string;
    compareStatus?: string;
    sources: string[];
  }[];
  errors: string[];
};

export const MERGED_FIX_COMMENT_MARKER = "<!-- underwright:merged-fix -->";
export const CLOSE_GATE_PR_FIELDS =
  "number,title,body,url,state,labels,headRefName,headRefOid,baseRefName,mergedAt,mergeCommit";

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Branch naming conventions used by the fleet. The issue number must be a
 *  path/number component, not embedded in a longer number or arbitrary prose. */
export function branchReferencesIssue(branch: string | undefined, issueNumber: number): boolean {
  if (!branch || !Number.isInteger(issueNumber) || issueNumber <= 0) return false;
  const n = escapeRe(String(issueNumber));
  const patterns = [
    // fix/8925, feat/8925-x, fix/gh-8925
    new RegExp(`(?:^|/)(?:fix|feat)/(?:gh-)?${n}(?:$|[-_])`, "i"),
    // uw/gh-8925, uw/gh-aura-8925, uw/groom-gh-aura-8925-c67460
    new RegExp(`(?:^|/)(?:uw/)?(?:groom-)?gh(?:-[a-z0-9]+)*-${n}(?:$|[-_])`, "i"),
  ];
  return patterns.some((re) => re.test(branch));
}

/** Exact numeral reference, including #N or owner/repo#N, but not a longer number. */
export function textReferencesIssue(text: string | undefined, issueNumber: number): boolean {
  if (!text || !Number.isInteger(issueNumber) || issueNumber <= 0) return false;
  return new RegExp(`(^|[^\\d])${escapeRe(String(issueNumber))}(?!\\d)`).test(text);
}

/** A reference with delivery intent. This deliberately excludes adjacent
 *  mentions such as "documents the defect filed as #123" — those are useful
 *  discovery hints but must not prove that the PR fixed the issue. */
export function textSignalsFix(text: string | undefined, issueNumber: number): boolean {
  if (!text || !Number.isInteger(issueNumber) || issueNumber <= 0) return false;
  const n = escapeRe(String(issueNumber));
  const marker = new RegExp(`uw:(?:groom-)?gh(?:-[a-z0-9]+)*-${n}(?!\\d)`, "i");
  const intent = new RegExp(
    `\\b(?:fix(?:es|ed)?|close(?:s|d)?|resolve(?:s|d)?|address(?:es|ed)?)\\b[\\s(:\\-/]*(?:[\\w.-]+\\/[\\w.-]+)?#?${n}(?!\\d)`,
    "i"
  );
  return marker.test(text) || intent.test(text);
}

const isMerged = (pr: CloseGatePr): boolean =>
  String(pr.state ?? "").toUpperCase() === "MERGED" || !!pr.mergedAt || !!pr.mergeCommit?.oid;

const isOpen = (pr: CloseGatePr): boolean => String(pr.state ?? "").toUpperCase() === "OPEN";
const isClosedUnmerged = (pr: CloseGatePr): boolean =>
  String(pr.state ?? "").toUpperCase() === "CLOSED" && !isMerged(pr);

function addCandidate(
  map: Map<number, CloseGateCandidate>,
  pr: CloseGatePr | undefined,
  issueNumber: number,
  source: string,
  strongHint = false
) {
  const num = Number(pr?.number);
  if (!Number.isInteger(num) || num <= 0) return;
  const strong = strongHint ||
    branchReferencesIssue(pr?.headRefName, issueNumber) ||
    textSignalsFix(pr?.title, issueNumber) ||
    textSignalsFix(pr?.body, issueNumber);
  const mentioned = textReferencesIssue(pr?.title, issueNumber) || textReferencesIssue(pr?.body, issueNumber);
  // Timeline cross-references are admitted as weak discovery hints even when
  // the fetched title/body does not itself mention the issue.
  const timelineHint = source.startsWith("timeline");
  if (!strong && !mentioned && !timelineHint) return;
  const prior = map.get(num);
  if (!prior) {
    map.set(num, { ...pr, number: num, strong, sources: [source] });
    return;
  }
  prior.strong = prior.strong || strong;
  if (!prior.sources.includes(source)) prior.sources.push(source);
  // Prefer the most complete PR row while preserving existing fields.
  for (const [k, v] of Object.entries(pr ?? {})) {
    if (v !== undefined && v !== null && (prior as any)[k] === undefined) (prior as any)[k] = v;
  }
}

function flattenTimeline(raw: unknown): any[] {
  const out: any[] = [];
  const walk = (x: unknown) => {
    if (Array.isArray(x)) for (const item of x) walk(item);
    else if (x && typeof x === "object") out.push(x);
  };
  walk(raw);
  return out;
}

function timelinePullNumber(event: any, repo: string): number | null {
  const html = String(event?.source?.issue?.html_url ?? "");
  const m = html.match(/^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)(?:[/?#].*)?$/i);
  if (!m) return null;
  if (m[1].toLowerCase() !== repo.toLowerCase()) return null;
  return Number(m[2]);
}

async function collectCandidates(
  repo: string,
  issueNumber: number,
  runner: CloseGateRunner
): Promise<{ candidates: Map<number, CloseGateCandidate>; evidenceCommentPresent: boolean; errors: string[] }> {
  const candidates = new Map<number, CloseGateCandidate>();
  const errors: string[] = [];
  let evidenceCommentPresent = false;

  // gh-727: old `gh` rejects headRefOid; the gate never needs it (delivery is
  // proven by mergeCommit + compare), so retry without it rather than error.
  const fields = CLOSE_GATE_PR_FIELDS.split(",");
  const collectList = async (prefix: string, source: string) => {
    try {
      const prs = (await ghJsonWithOptionalHead(runner, prefix, fields)).result as CloseGatePr[];
      for (const pr of Array.isArray(prs) ? prs : []) addCandidate(candidates, pr, issueNumber, source);
    } catch (error) {
      errors.push(`${source}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  await collectList(`pr list --repo ${repo} --state all --limit 1000`, "pr-list");
  await collectList(
    `pr list --repo ${repo} --state all --limit 200 --search "${issueNumber} in:title,body"`,
    "pr-search"
  );

  let timeline: any[] = [];
  try {
    timeline = flattenTimeline(await runner(`api repos/${repo}/issues/${issueNumber}/timeline --paginate --slurp`));
  } catch (error) {
    errors.push(`timeline: ${error instanceof Error ? error.message : String(error)}`);
  }

  const fetchNumbers = new Set<number>();
  for (const event of timeline) {
    if (event?.event === "commented" && String(event?.body ?? "").includes(MERGED_FIX_COMMENT_MARKER)) {
      evidenceCommentPresent = true;
    }
    const num = timelinePullNumber(event, repo);
    if (!num) continue;
    const eventName = String(event?.event ?? "");
    if (eventName !== "cross-referenced" && eventName !== "connected") continue;
    // A manually connected PR is strong evidence. Cross-references are only
    // discovery hints until the PR's own branch/title/body proves intent.
    const strongHint = eventName === "connected";
    addCandidate(candidates, { number: num }, issueNumber, `timeline-${eventName}`, strongHint);
    fetchNumbers.add(num);
  }

  for (const num of fetchNumbers) {
    const prior = candidates.get(num);
    // Fetch details for timeline-only rows. Rows already discovered through
    // the PR list/search normally carry every field needed.
    if (prior?.state && prior.mergeCommit !== undefined) continue;
    try {
      const detail = (await ghJsonWithOptionalHead(runner, `pr view ${num} --repo ${repo}`, fields)).result as CloseGatePr;
      const source = prior?.sources.find((s) => s.startsWith("timeline")) ?? "timeline";
      addCandidate(candidates, detail, issueNumber, `${source}-detail`, prior?.strong === true);
    } catch (error) {
      errors.push(`pr-${num}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return { candidates, evidenceCommentPresent, errors };
}

/** Pure decision over collected candidates. Exported separately so the
 *  validation script can pin down precedence without shelling out. */
export function evaluateCloseCandidates(
  input: CloseGateCandidate[],
  configuredBase: string,
  extras: { evidenceCommentPresent?: boolean; errors?: string[] } = {}
): CloseGateVerdict {
  const candidates = [...input].sort((a, b) => a.number - b.number);
  const summaries = candidates.map((c) => ({
    number: c.number,
    state: String(c.state ?? ""),
    strong: c.strong,
    baseRefName: c.baseRefName,
    mergedAt: c.mergedAt ?? null,
    sha: c.mergeCommit?.oid,
    compareStatus: c.compareStatus,
    sources: [...c.sources],
  }));
  const baseOut = (verdict: Omit<CloseGateVerdict, "candidates" | "errors" | "evidenceCommentPresent">): CloseGateVerdict => ({
    ...verdict,
    candidates: summaries,
    errors: extras.errors ?? [],
    evidenceCommentPresent: extras.evidenceCommentPresent ?? false,
  });

  const positives: { c: CloseGateCandidate; base: string; sha: string }[] = [];
  const wrongBase: CloseGateCandidate[] = [];
  const merged = candidates.filter(isMerged);
  for (const c of merged.filter((x) => x.strong)) {
    const targetBase = configuredBase.trim();
    if (!targetBase || (configuredBase && c.baseRefName && c.baseRefName !== configuredBase)) {
      wrongBase.push(c);
      continue;
    }
    const sha = c.mergeCommit?.oid ?? "";
    if (!sha || !/^[0-9a-f]{7,64}$/i.test(sha)) {
      wrongBase.push(c);
      continue;
    }
    const compare = String(c.compareStatus ?? "").trim().toLowerCase();
    if (compare !== "ahead" && compare !== "identical") {
      wrongBase.push(c);
      continue;
    }
    positives.push({ c, base: targetBase, sha });
  }

  if (positives.length) {
    positives.sort((a, b) => String(b.c.mergedAt ?? "").localeCompare(String(a.c.mergedAt ?? "")) || b.c.number - a.c.number);
    const chosen = positives[0];
    return baseOut({
      eligible: true,
      reason: "merged_on_base",
      pr: chosen.c.number,
      sha: chosen.sha,
      url: chosen.c.url,
      base: chosen.base,
      compare: chosen.c.compareStatus,
    });
  }

  const opens = candidates.filter(isOpen);
  if (opens.length) {
    const strongOpen = opens.find((c) => c.strong) ?? opens[0];
    return baseOut({ eligible: false, reason: "pr_open", pr: strongOpen.number, url: strongOpen.url });
  }

  const closed = candidates.filter(isClosedUnmerged);
  if (closed.length) {
    const strongClosed = closed.find((c) => c.strong) ?? closed[0];
    return baseOut({ eligible: false, reason: "pr_closed_unmerged", pr: strongClosed.number, url: strongClosed.url });
  }

  if (wrongBase.length) {
    const c = wrongBase[0];
    return baseOut({
      eligible: false,
      reason: "not_on_base",
      pr: c.number,
      url: c.url,
      base: configuredBase || undefined,
      compare: c.compareStatus,
      sha: c.mergeCommit?.oid,
    });
  }

  return baseOut({ eligible: false, reason: "no_pr" });
}

function pathPart(s: string): string {
  return encodeURIComponent(s).replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** Discover candidate PRs, verify merge/base reachability through the GitHub
 *  compare API, and return the close/label decision. A failure to discover a
 *  PR is conservative: it can refuse, but it can never prove delivery. */
export async function closeEligibility(
  repo: string,
  issueNumber: number,
  configuredBase: string,
  runner: CloseGateRunner
): Promise<CloseGateVerdict> {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error(`invalid GitHub repo slug: ${repo}`);
  if (!Number.isInteger(issueNumber) || issueNumber <= 0) throw new Error(`invalid GitHub issue number: ${issueNumber}`);
  const collected = await collectCandidates(repo, issueNumber, runner);
  const candidates = [...collected.candidates.values()];
  const errors = [...collected.errors];
  let effectiveBase = configuredBase.trim();
  const resolveBase = async () => {
    if (effectiveBase) return effectiveBase;
    try {
      effectiveBase = String(await runner(`api repos/${repo} --jq .default_branch`)).trim().replace(/^"|"$/g, "");
    } catch (error) {
      errors.push(`default-branch: ${error instanceof Error ? error.message : String(error)}`);
    }
    return effectiveBase;
  };

  for (const c of candidates.filter((x) => x.strong && isMerged(x))) {
    const targetBase = await resolveBase();
    const sha = c.mergeCommit?.oid ?? "";
    if (!targetBase || (effectiveBase && c.baseRefName && c.baseRefName !== effectiveBase)) continue;
    if (!/^[0-9a-f]{7,64}$/i.test(sha)) continue;
    try {
      const raw = await runner(`api repos/${repo}/compare/${sha}...${pathPart(targetBase)} --jq .status`);
      c.compareStatus = String(raw).trim().replace(/^"|"$/g, "").toLowerCase();
    } catch (error) {
      c.compareError = error instanceof Error ? error.message : String(error);
      c.compareStatus = "compare_error";
      errors.push(`compare pr-${c.number}: ${c.compareError}`);
    }
  }

  return evaluateCloseCandidates(candidates, effectiveBase, {
    evidenceCommentPresent: collected.evidenceCommentPresent,
    errors,
  });
}
