// gh-558: reuse library — pure logic shared by both store backends and the
// harvest sweep. Harvest → curate → expose:
//   harvest: candidate files from a completed job's diff become `candidate`
//            helpers (buildHelperCandidates),
//   curate:  status moves candidate → curated → deprecated (curate_helper),
//   expose:  get_helper serves source + metadata under a stable module
//            specifier (helperModuleSpecifier) that a future codemode runtime
//            can resolve as `import … from "underwright:helper/<id>"`.
import { createHash } from "node:crypto";
import { HELPER_STATUSES, type HelperStatus } from "./schema.js";

export { HELPER_STATUSES, type HelperStatus };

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
  content?: string; usage?: string; language?: string; status?: string;
  source_job_id?: string; source_task_id?: string;
}
export interface GetHelperArgs { id?: string; path?: string; symbol?: string; include_deprecated?: boolean }
export interface CurateHelperArgs { id: string; status: string; agent_id: string; reason?: string }
export interface HarvestHelpersArgs { agent_id: string; job_id?: string; task_id?: string; files: HarvestFile[] }

/** Validation shared by both backends' registerHelper. */
export function checkRegisterHelper(a: RegisterHelperArgs): string | null {
  if (a.status !== undefined && a.status !== "candidate" && a.status !== "curated")
    return "status must be candidate or curated at registration (use curate_helper to deprecate)";
  if (a.content !== undefined && Buffer.byteLength(a.content) > MAX_HELPER_BYTES)
    return `content exceeds ${MAX_HELPER_BYTES} bytes`;
  return null;
}
