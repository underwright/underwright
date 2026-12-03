// Leaf timestamp helpers — imported by digest.ts, sprint-metrics.ts, and
// anything else that must NOT pull in the digest pipeline (no imports here).

export function normalizeTimestamp(raw: unknown): string | null {
  if (raw instanceof Date) {
    return Number.isFinite(raw.getTime()) ? raw.toISOString() : null;
  }
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (!s) return null;
  const isoCandidate = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(s)
    ? `${s.replace(" ", "T")}Z`
    : s;
  const ms = Date.parse(isoCandidate);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}
