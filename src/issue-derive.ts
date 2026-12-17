// gh-568: derive triage fields (ac_ids, estimate) from a GitHub issue's own
// structure at sync time, so well-formed issues land on the board already
// past the definition-of-ready gate. Pure functions — no store, no I/O.
//
// Failure mode is deliberate: anything unparseable yields no opinion, and the
// task imports exactly as before (ac_ids [], estimate "") for the groom job.
// Callers apply the result ONLY when creating a new task — never on re-sync —
// so hand-triaged fields are never clobbered.

export type Estimate = "S" | "M" | "L";

export interface IssueDerivedFields {
  ac_ids?: string[];
  estimate?: Estimate;
}

/** Most ACs a single issue may contribute; extra bullets are dropped. */
export const MAX_DERIVED_ACS = 20;
/** Longest slug kept per AC, trimmed back to a word boundary. */
export const MAX_AC_SLUG = 48;

/** Story points → effort bucket: S (≤3), M (4–8), L (>8). */
export function pointsToEstimate(n: number): Estimate | undefined {
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return n <= 3 ? "S" : n <= 8 ? "M" : "L";
}

/** Strip inline markdown and reduce an AC bullet to a kebab-case id. */
export function slugifyAc(text: string): string {
  const plain = text
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1") // [label](url) → label
    .replace(/[`*_~]/g, " ")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (plain.length <= MAX_AC_SLUG) return plain;
  const cut = plain.slice(0, MAX_AC_SLUG + 1);
  const at = cut.lastIndexOf("-");
  return (at > 0 ? cut.slice(0, at) : plain.slice(0, MAX_AC_SLUG)).replace(/-+$/, "");
}

/** A section header line: `## Title`, `**Title**`, `**Title:**`, `**Title**:`.
 *  Returns the title text, or null when the line is not a header. */
function sectionTitle(line: string): string | null {
  const t = line.trim();
  const h = t.match(/^#{1,6}\s*(.+?)\s*#*$/);
  if (h) return h[1].replace(/[*_]+/g, "").trim();
  const b = t.match(/^\*\*([^*]+?)\*\*\s*:?\s*$/);
  if (b) return b[1].replace(/:+$/, "").trim();
  return null;
}

const AC_TITLE = /^(ac|acs|acceptance(\s+criteria)?)\b/i;
const BULLET = /^\s{0,3}(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s*)?(.*)$/;

/** Acceptance-criteria ids out of an issue body: bullets (dash, star, plus,
 *  numbered; checkbox or plain) under an `AC` / `Acceptance` / `Acceptance
 *  criteria` section — markdown heading or a bold-only line. Explicit ids win
 *  (`- \`id\`: text`, `- id: text`, `- \`a\`, \`b\``); otherwise the bullet
 *  text is slugified. Deduped, capped at MAX_DERIVED_ACS. Empty when there is
 *  no such section — no guessing from stray checkboxes elsewhere. */
export function parseAcceptanceIds(body: string | null | undefined): string[] {
  if (!body) return [];
  const out: string[] = [];
  let inAc = false;
  let inFence = false;
  for (const line of body.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) { inFence = !inFence; continue; }
    if (inFence) continue;
    const title = sectionTitle(line);
    if (title !== null) { inAc = AC_TITLE.test(title); continue; }
    if (!inAc) continue;
    const item = BULLET.exec(line);
    if (!item) continue;
    const text = item[1].trim();
    if (!text) continue;
    const list = /^`[^`]+`(?:\s*,\s*`[^`]+`)+\s*$/.test(text);
    // gh-605: a leading code span is an explicit id only when slug-shaped and
    // followed by `:` or the whole bullet — a prose bullet that merely opens
    // with code gets slugified from its full text instead.
    const explicit = /^`([a-z0-9][a-z0-9_-]{0,40})`(?:\s*:\s|\s*$)/.exec(text)
      ?? /^([a-z0-9][a-z0-9_-]{0,40}):\s/i.exec(text);
    const ids = list ? [...text.matchAll(/`([^`]+)`/g)].map(m => m[1])
      : explicit ? [explicit[1]]
      : [slugifyAc(text)];
    for (let id of ids) {
      if (!id) continue;
      if (out.includes(id)) {
        if (list || explicit) continue; // an explicit id repeated is the same AC
        let n = 2;
        while (out.includes(`${id}-${n}`)) n++;
        id = `${id}-${n}`;
      }
      out.push(id);
      if (out.length >= MAX_DERIVED_ACS) return out;
    }
  }
  return out;
}

function valueToEstimate(raw: string): Estimate | undefined {
  const v = raw.replace(/[*_`]/g, "").trim().toLowerCase();
  const word = v.match(/^(s|m|l|small|medium|large)\b/);
  if (word) return word[1][0].toUpperCase() as Estimate;
  const num = v.match(/^(?:(?:sp|est)[-: ]?)?(\d+)/);
  return num ? pointsToEstimate(Number(num[1])) : undefined;
}

/** `**Estimate**: M` / `**Estimate:** 5` / `## Estimate` + next line. */
export function parseEstimateLine(body: string | null | undefined): Estimate | undefined {
  if (!body) return undefined;
  const lines = body.replace(/\r\n?/g, "\n").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const inline = lines[i].match(/^\s*(?:[-*+]\s+)?\*\*estimate:?\*\*\s*:?\s*(\S.*)$/i);
    if (inline) return valueToEstimate(inline[1]);
    const title = sectionTitle(lines[i]);
    if (title !== null && /^estimate:?$/i.test(title)) {
      const next = lines.slice(i + 1).find((l) => l.trim());
      return next ? valueToEstimate(next.replace(/^\s*[-*+]\s+/, "")) : undefined;
    }
  }
  return undefined;
}

/** `sp-N` / `est-N` (also `sp:N`, `spN`) label → bucket. First match wins. */
export function estimateFromPointLabels(labels: unknown): Estimate | undefined {
  for (const l of Array.isArray(labels) ? labels : []) {
    const name = typeof l === "string" ? l : typeof (l as any)?.name === "string" ? (l as any).name : "";
    const m = name.trim().match(/^(?:sp|est)[-:]?(\d+)$/i);
    if (m) {
      const e = pointsToEstimate(Number(m[1]));
      if (e) return e;
    }
  }
  return undefined;
}

/** Shared derivation for github sync, the issue webhook, and any other import
 *  path. Fields absent from the result mean "no opinion" — leave them empty. */
export function deriveIssueFields(issue: { body?: unknown; labels?: unknown }): IssueDerivedFields {
  const body = typeof issue.body === "string" ? issue.body : "";
  const out: IssueDerivedFields = {};
  const ac = parseAcceptanceIds(body);
  if (ac.length) out.ac_ids = ac;
  const est = estimateFromPointLabels(issue.labels) ?? parseEstimateLine(body);
  if (est) out.estimate = est;
  return out;
}
