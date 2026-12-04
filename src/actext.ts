// gh-444: a task only executes well when each ac_id carries its criterion
// text (or a host-resolvable reference such as a source-workspace path).
// Bare ids — as produced by pre-fix uw-mirror copies — leave agents unable
// to determine acceptance. These helpers decide which ac_ids lack text so
// intake can mark them and dispatch can prefer groomed copies.

const STRIP = /[-*\s`'"[\]():—–]/g;

/** A description line covers an ac_id when it names the id and adds real
 *  criterion text beyond markdown checklist/backtick punctuation. */
function lineCarriesText(line: string, id: string): boolean {
  const idx = line.indexOf(id);
  if (idx < 0) return false;
  const rest = (line.slice(0, idx) + line.slice(idx + id.length)).replace(STRIP, "");
  return rest.length >= 8;
}

/** ac_ids with no usable text: not keyed in ac_map and not carried by a
 *  description line. Returns [] when every criterion is covered. */
export function acTextMissing(
  acIds: readonly string[] | undefined | null,
  acMap: Record<string, unknown> | undefined | null,
  description: string | undefined | null,
): string[] {
  const lines = (description ?? "").split(/\r?\n/);
  return (acIds ?? []).filter(id => {
    const mapped = acMap?.[id];
    if (typeof mapped === "string" && mapped.trim()) return false;
    return !lines.some(l => lineCarriesText(l, id));
  });
}

/** Parse an ac_map column value (JSON text or already-decoded object). */
export function parseAcMap(v: unknown): Record<string, string> {
  let obj: unknown = v;
  if (typeof v === "string") {
    try { obj = JSON.parse(v); } catch { return {}; }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return {};
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(obj as Record<string, unknown>)) {
    if (typeof val === "string") out[k] = val;
  }
  return out;
}
