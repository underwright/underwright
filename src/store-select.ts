/** Declared store selection (gh-274, per gh-268 pillar 2).
 *
 *  The 2026-11-28 split-brain (gh-272) happened because which backend a
 *  board used was ambient env-file state: DATABASE_URL present → Postgres,
 *  absent → a SQLite file silently created in the cwd. `UNDERWRIGHT_STORE`
 *  makes the choice explicit and singular:
 *
 *    UNDERWRIGHT_STORE=postgres  DATABASE_URL required; SQLite is never opened.
 *                                This is the Lakebase cutover setting.
 *    UNDERWRIGHT_STORE=sqlite    DATABASE_URL must be unset (both set = two
 *                                sources of truth — refuse to start).
 *    unset                       legacy inference, reported as undeclared.
 *
 *  Pure — no I/O — so it is testable and reusable by /health self-report. */

export type StoreBackend = "postgres" | "sqlite";

export type StoreSelection =
  | { ok: true; backend: StoreBackend; declared: boolean; location: string }
  | { ok: false; error: string };

export const STORE_ENV = "UNDERWRIGHT_STORE";

/** Strip credentials from a connection URL for safe self-report. */
export function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    u.username = u.username ? "***" : "";
    u.password = "";
    u.search = "";
    return u.toString();
  } catch {
    return "<unparseable DATABASE_URL>";
  }
}

export function resolveStoreSelection(
  env: Record<string, string | undefined>,
  dbPath: string,
): StoreSelection {
  const raw = (env[STORE_ENV] ?? "").trim().toLowerCase();
  const url = env.DATABASE_URL?.trim() || undefined;
  if (raw === "postgres" || raw === "pg" || raw === "lakebase") {
    if (!url) return { ok: false, error: `${STORE_ENV}=${raw} but DATABASE_URL is not set — refusing to fall back to SQLite` };
    return { ok: true, backend: "postgres", declared: true, location: redactUrl(url) };
  }
  if (raw === "sqlite") {
    if (url) return { ok: false, error: `${STORE_ENV}=sqlite but DATABASE_URL is also set — two sources of truth; unset one` };
    return { ok: true, backend: "sqlite", declared: true, location: dbPath };
  }
  if (raw) return { ok: false, error: `${STORE_ENV}=${raw} is not one of postgres|sqlite` };
  return url
    ? { ok: true, backend: "postgres", declared: false, location: redactUrl(url) }
    : { ok: true, backend: "sqlite", declared: false, location: dbPath };
}

/** Per-table migration verification: source vs target row counts and
 *  primary-key coverage. A table passes when the target holds every source
 *  key (target may be ahead after cutover, never behind). */
export type TableCounts = { table: string; source: number; target: number; missing_keys?: number };
export type TableVerdict = TableCounts & { pass: boolean; reason: string };

export function verifyMigrationCounts(rows: TableCounts[]): { pass: boolean; tables: TableVerdict[] } {
  const tables = rows.map((r): TableVerdict => {
    if (r.missing_keys && r.missing_keys > 0) return { ...r, pass: false, reason: `${r.missing_keys} source keys absent in target` };
    if (r.target < r.source) return { ...r, pass: false, reason: `target behind source by ${r.source - r.target}` };
    return { ...r, pass: true, reason: r.target === r.source ? "equal" : `target ahead by ${r.target - r.source}` };
  });
  return { pass: tables.every((t) => t.pass), tables };
}
