// gh-558: reuse library — pure logic shared by both store backends and the
// harvest sweep. Harvest → curate → expose:
//   harvest: candidate files from a completed job's diff become `candidate`
//            helpers (buildHelperCandidates),
//   curate:  status moves candidate → curated → deprecated (curate_helper),
//   expose:  get_helper serves source + metadata under a stable module
//            specifier (helperModuleSpecifier) that a future codemode runtime
//            can resolve as `import … from "underwright:helper/<id>"`.
import { createHash } from "node:crypto";
import { HELPER_STATUSES, HELPER_SERVABLE_STATUSES, type HelperStatus } from "./schema.js";

export { HELPER_STATUSES, HELPER_SERVABLE_STATUSES, type HelperStatus };

/** Largest helper body the library stores or harvests (bytes). */
export const MAX_HELPER_BYTES = 64 * 1024;
/** At most this many candidates proposed per harvested job. */
export const MAX_CANDIDATES_PER_JOB = 20;

export const isHelperStatus = (s: unknown): s is HelperStatus =>
  typeof s === "string" && (HELPER_STATUSES as readonly string[]).includes(s);

/** Line endings + trailing whitespace never make two helpers distinct. */
export function normalizeHelperContent(content: string): string {
  return content.replace(/\r\n?/g, "\n").split("\n").map((l) => l.replace(/[ \t]+$/, "")).join("\n").trim() + "\n";
}

export function helperContentHash(content: string): string {
  return `sha256:${createHash("sha256").update(normalizeHelperContent(content)).digest("hex")}`;
}

/** Stable import specifier for a helper id — the codemode contract. */
export const helperModuleSpecifier = (id: string) => `underwright:helper/${id}`;

const LANGS: Record<string, string> = {
  ".ts": "typescript", ".mts": "typescript", ".cts": "typescript",
  ".js": "javascript", ".mjs": "javascript", ".cjs": "javascript",
  ".sh": "shell", ".bash": "shell", ".py": "python",
};

export function helperLanguage(path: string): string {
  const m = /\.[A-Za-z0-9]+$/.exec(path);
  return (m && LANGS[m[0].toLowerCase()]) || "";
}

const EXCLUDE = [/(^|\/)node_modules\//, /(^|\/)dist\//, /(^|\/)\.uw\//, /(^|\/)\.[^/]+\//, /(^|\/)test\//, /(^|\/)tests\//, /\.(test|spec)\.[a-z]+$/, /\.d\.ts$/];
const INCLUDE = [/^scripts\//, /(^|\/)utils?\//, /(^|\/)helpers?\//, /(^|\/)[^/]*validat[^/]*$/i];

/** Harvest rule: new/changed source under scripts/**, utils/**, helpers/**,
 *  or any validator file — never tests, build output, or dot-dirs. */
export function isHelperCandidatePath(path: string): boolean {
  const p = path.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!helperLanguage(p)) return false;
  if (EXCLUDE.some((r) => r.test(p))) return false;
  return INCLUDE.some((r) => r.test(p));
}

/** First exported (or top-level) function/const/class name, else "". */
export function guessHelperSymbol(content: string, language: string): string {
  const pats = language === "python"
    ? [/^def\s+([A-Za-z_]\w*)/m, /^class\s+([A-Za-z_]\w*)/m]
    : language === "shell"
      ? [/^(?:function\s+)?([A-Za-z_][\w-]*)\s*\(\)\s*\{/m]
      : [/^export\s+(?:default\s+)?(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)/m,
         /^export\s+(?:const|let|class)\s+([A-Za-z_$][\w$]*)/m];
  for (const r of pats) { const m = r.exec(content); if (m) return m[1]; }
  return "";
}

/** Leading comment block (after any shebang), collapsed to one line. */
export function guessHelperSummary(content: string, path: string): string {
  const lines = content.replace(/\r\n?/g, "\n").split("\n");
  let i = lines[0]?.startsWith("#!") ? 1 : 0;
  const out: string[] = [];
  for (; i < lines.length && out.length < 6; i++) {
    const l = lines[i].trim();
    if (!l && !out.length) continue;
    const m = /^(?:\/\/+|#+|\/\*+|\*+\/?|""")\s?(.*?)(?:\*\/)?$/.exec(l);
    if (!m || /^(?:import|export|const|function|def|set -)/.test(l)) break;
    if (m[1]) out.push(m[1].trim());
  }
  const s = out.join(" ").replace(/\s+/g, " ").trim();
  return (s || `Harvested helper ${path}`).slice(0, 400);
}

export interface HarvestFile { path: string; content: string }
export interface HelperCandidate {
  path: string; symbol: string; kind: "util" | "pattern" | "config" | "fixture";
  summary: string; content: string; language: string; content_hash: string;
}

/** Pick harvestable files and shape them as candidate registrations. Pure:
 *  the store decides what is a duplicate. Returns skip reasons too. */
export function buildHelperCandidates(files: HarvestFile[]): { candidates: HelperCandidate[]; skipped: { path: string; reason: string }[] } {
  const candidates: HelperCandidate[] = [];
  const skipped: { path: string; reason: string }[] = [];
  const seen = new Set<string>();
  for (const f of files) {
    if (!isHelperCandidatePath(f.path)) { skipped.push({ path: f.path, reason: "path not a helper location" }); continue; }
    if (!f.content?.trim()) { skipped.push({ path: f.path, reason: "empty" }); continue; }
    if (Buffer.byteLength(f.content) > MAX_HELPER_BYTES) { skipped.push({ path: f.path, reason: "too large" }); continue; }
    if (f.content.includes("\u0000")) { skipped.push({ path: f.path, reason: "binary" }); continue; }
    const content_hash = helperContentHash(f.content);
    if (seen.has(content_hash)) { skipped.push({ path: f.path, reason: "duplicate in batch" }); continue; }
    if (candidates.length >= MAX_CANDIDATES_PER_JOB) { skipped.push({ path: f.path, reason: "per-job cap" }); continue; }
    seen.add(content_hash);
    const language = helperLanguage(f.path);
    candidates.push({
      path: f.path, language, content: f.content, content_hash,
      symbol: guessHelperSymbol(f.content, language),
      kind: /(^|\/)fixtures?\//.test(f.path) ? "fixture" : "util",
      summary: guessHelperSummary(f.content, f.path),
    });
  }
  return { candidates, skipped };
}

/** Public shape of a helper row (content optional for list views). */
export function projectHelper(r: any, withContent = true) {
  if (!r) return r;
  const out: any = {
    id: r.id, path: r.path, symbol: r.symbol, kind: r.kind, summary: r.summary,
    status: r.status || "candidate", language: r.language || "", usage: r.usage || "",
    why: r.why || "", tests: r.tests || "", test_evidence: r.test_evidence || "",
    test_status: r.test_status || "", missing: helperMissingFields(r),
    rubric_score: r.rubric_score ?? null,
    content_hash: r.content_hash || null, has_source: !!r.content,
    source_job_id: r.source_job_id ?? null, source_task_id: r.source_task_id ?? null,
    agent_id: r.agent_id, created_at: r.created_at, updated_at: r.updated_at ?? null,
    module: helperModuleSpecifier(r.id),
  };
  if (withContent) out.content = r.content || "";
  return out;
}

export interface RegisterHelperArgs {
  agent_id: string; path: string; symbol?: string; kind: string; summary: string;
  content?: string; usage?: string; why?: string; tests?: string; test_evidence?: string;
  test_status?: string; language?: string; status?: string;
  source_job_id?: string; source_task_id?: string;
}
export interface GetHelperArgs {
  id?: string; path?: string; symbol?: string;
  include_deprecated?: boolean;
  /** gh-729: also serve incomplete/needs_revision rows (review + triage tooling). */
  include_unlisted?: boolean;
}
export interface CurateHelperArgs { id: string; status: string; agent_id: string; reason?: string; note?: string }
export interface HarvestHelpersArgs { agent_id: string; job_id?: string; task_id?: string; files: HarvestFile[] }
export interface HelperCaller { agent_id?: string; job_id?: string; task_id?: string }

/** gh-729 quality gate: fields a helper must carry before it can be `candidate`
 *  (i.e. served to agents). Missing any of these lands it in `incomplete`. */
export const HELPER_QUALITY_FIELDS = ["usage", "why", "tests", "test_evidence"] as const;
export function helperMissingFields(r: { usage?: string; why?: string; tests?: string; test_evidence?: string }): string[] {
  return HELPER_QUALITY_FIELDS.filter((f) => !(r as any)[f]?.trim());
}

/** Registration status: explicit candidate/curated wins (curate_helper
 *  enforces the bar for `curated` itself); otherwise incomplete until every
 *  quality field is present. Harvests land here too. */
export function helperRegistrationStatus(a: RegisterHelperArgs): string {
  if (a.status) return a.status;
  return helperMissingFields(a).length ? "incomplete" : "candidate";
}

/** May this status be served to agents through search/get? */
export const isHelperServable = (status: string) =>
  (HELPER_SERVABLE_STATUSES as readonly string[]).includes(status);

/** gh-729 curate gates. Returns null when the transition is allowed. */
export function checkCurateHelper(r: { status: string; content?: string; test_status?: string; usage?: string; why?: string; tests?: string; test_evidence?: string } | null, a: CurateHelperArgs): string | null {
  if (!r) return "helper not found";
  if (r.status === a.status) return null;
  if (a.status === "curated") {
    const missing = helperMissingFields(r);
    if (missing.length) return `cannot curate: missing quality fields (${missing.join(", ")}) — fill them or curate to needs_revision`;
    if (r.test_status === "failing") return "cannot curate: test_status is failing";
    if (!r.content) return "cannot curate: helper has no source content";
  }
  if (a.status === "needs_revision" && !(a.note ?? a.reason)?.trim())
    return "needs_revision requires a note naming what to fix (e.g. the failed rubric dimensions)";
  return null;
}

/** Validation shared by both backends' registerHelper. */
export function checkRegisterHelper(a: RegisterHelperArgs): string | null {
  if (a.status !== undefined && a.status !== "candidate" && a.status !== "curated" && a.status !== "incomplete")
    return "status must be candidate, curated or incomplete at registration (use curate_helper for review states)";
  if (a.content !== undefined && Buffer.byteLength(a.content) > MAX_HELPER_BYTES)
    return `content exceeds ${MAX_HELPER_BYTES} bytes`;
  return null;
}

// ---- gh-765: machine-readable quality rubric -----------------------------

export interface RubricCheck {
  id: string;          // stable machine id — reviewers and auto-pipeline key on these
  passed: boolean;
  score: number;       // points earned 0..weight
  weight: number;      // points available (dimensions sum to 100)
  hard: boolean;       // hard gate: failure blocks approval regardless of total
  detail: string;      // what was observed
  fix: string;         // rework criterion — what to change to pass
}

export interface HelperRubricResult {
  score: number;                    // 0..100
  threshold: number;                // approval gate
  decision: "approve" | "rework";   // hard-fail OR score<threshold → rework
  checks: RubricCheck[];
  missing: string[];                // rework criteria for the failing checks
}

export const HELPER_RUBRIC_THRESHOLD = 80;

// ---- gh-767: automated first-pass review ----------------------------------

/** Agent id recorded on auto-review transitions. */
export const AUTO_REVIEWER = "auto-reviewer";
/** Score bands: >=85 auto-curate, 60-84 human band, <60/hard-fail rework. */
export const AUTO_APPROVE_SCORE = 85;
export const AUTO_REVIEW_SCORE = 60;
/** Daily cap so a broken scorer cannot flood `curated`. */
export const AUTO_APPROVE_DAILY_LIMIT = 20;

/** Map a rubric result onto the auto-review transition for a registration.
 *  Returns null when the helper is a metadata shell (nothing to review). */
export function helperAutoStatus(r: { content?: string | null }, rub: HelperRubricResult):
  { status: HelperStatus; note: string } | null {
  if (!r.content?.trim()) return null;
  const breakdown = rub.checks.map((c) => `${c.id}=${c.passed ? c.weight : 0}/${c.weight}`).join(" ");
  const head = `auto_review score=${rub.score}/100`;
  if (rub.decision === "approve" && rub.score >= AUTO_APPROVE_SCORE)
    return { status: "curated", note: `${head} auto-approved: ${breakdown}` };
  if (rub.decision !== "approve" || rub.score < AUTO_REVIEW_SCORE)
    return { status: "needs_revision", note: `${head} below gate: ${breakdown} :: ${rub.missing.join(" | ")}` };
  return { status: "in_review", note: `${head} routed to human review: ${breakdown}` };
}

/** Secret-shaped strings that must never ship in a shared helper. */
const SECRET_PATTERNS = [
  /AKIA[0-9A-Z]{16}/, /-----BEGIN [A-Z ]*PRIVATE KEY-----/, /\bdapi[0-9a-f]{16,}\b/i,
  /\b(password|passwd|secret|api[_-]?key|token)\s*[:=]\s*["'][^"'\n]{8,}/i,
  /xox[baprs]-[0-9A-Za-z-]{10,}/, /gh[pousr]_[0-9A-Za-z]{20,}/,
];

/** gh-765 rubric. Weights sum to 100; `hard` dimensions veto approval.
 *  Deliberately deterministic — no LLM judgement — so the gate is the same
 *  for human (#766) and automated (#767) reviewers. */
export function helperRubric(r: {
  content?: string | null; summary?: string; usage?: string; why?: string;
  tests?: string; test_evidence?: string; test_status?: string;
  path?: string; kind?: string; symbol?: string | null;
}): HelperRubricResult {
  const content = r.content ?? "";
  const bytes = content ? Buffer.byteLength(content) : 0;
  const check = (id: string, weight: number, hard: boolean, passed: boolean, detail: string, fix: string): RubricCheck =>
    ({ id, passed, score: passed ? weight : 0, weight, hard, detail, fix });
  const checks: RubricCheck[] = [
    check("has_source", 15, true, bytes > 0 && bytes <= MAX_HELPER_BYTES,
      bytes ? `source ${bytes}B` : "no source content",
      "register the helper with `content` — the library serves source, not pointers"),
    check("safe_content", 15, true,
      bytes > 0 && !SECRET_PATTERNS.some((p) => p.test(content)),
      bytes ? (SECRET_PATTERNS.some((p) => p.test(content)) ? "secret-shaped string in source" : "no secret-shaped strings") : "no source to scan",
      "remove credentials/keys/tokens from the helper body before review"),
    check("purpose", 15, true,
      !!(r.summary?.trim() && r.summary.trim().length >= 10 && r.why?.trim()),
      `summary ${r.summary?.trim().length ?? 0} chars, why ${r.why ? "present" : "missing"}`,
      "write a one-line summary (≥10 chars) and `why`: when to reach for this helper"),
    check("usage_docs", 15, false,
      !!(r.usage?.trim() && /[({$`]|--?\w/.test(r.usage)),
      r.usage?.trim() ? "usage example present" : "usage missing or non-invocation",
      "add `usage`: an example invocation (call, args, caveats) an agent can adapt"),
    check("test_evidence", 20, true,
      !!(r.tests?.trim() && r.test_evidence?.trim()) && r.test_status !== "failing",
      !r.tests?.trim() ? "tests field missing"
        : !r.test_evidence?.trim() ? "test_evidence missing"
        : r.test_status === "failing" ? "test_status=failing" : "tests + evidence present",
      "cite `tests` (names/paths) and `test_evidence` (the run and its verdict); a failing suite must be fixed, not curated"),
    check("identity", 10, false,
      !!(r.path?.trim() && (isHelperCandidatePath(r.path) || r.symbol?.trim())),
      `path=${r.path ?? ""} symbol=${r.symbol ?? ""}`,
      "give the helper a helper-shaped path (scripts/**, utils/**, helpers/**, validators) or a named symbol"),
    check("completeness", 10, false,
      helperMissingFields(r).length === 0,
      helperMissingFields(r).length ? `missing: ${helperMissingFields(r).join(", ")}` : "all quality fields present",
      "fill every quality field: usage, why, tests, test_evidence"),
  ];
  const score = checks.reduce((n, c) => n + c.score, 0);
  const hardFailed = checks.some((c) => c.hard && !c.passed);
  const decision = !hardFailed && score >= HELPER_RUBRIC_THRESHOLD ? "approve" : "rework";
  return {
    score, threshold: HELPER_RUBRIC_THRESHOLD, decision, checks,
    missing: checks.filter((c) => !c.passed).map((c) => `${c.id}: ${c.fix}`),
  };
}
