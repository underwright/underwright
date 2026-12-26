#!/usr/bin/env node
// Velocity report — story points/tasks closed per ISO week from the events
// audit log, plus cycle time and per-agent breakdown. Read-only.
//
// Run on any host that can reach the DB:
//   node scripts/velocity-report.mjs --db-url "postgres://user:pw@host/db" [--weeks 12]
// On the alandesktop HA leader, build the member-role URL from env:
//   source <(grep -E '^(DATABASE_URL|UNDERWRIGHT_HA_)' ~/.config/underwright/standby-ha.env | sed 's/^/export /')
//   node scripts/velocity-report.mjs   # uses DATABASE_URL + HA domain/instance/password env
//
// Requires `npm run build` (imports dist/velocity.js). --json prints the raw
// VelocityReport the /board velocity panel renders.
// Points mapping mirrors issue-derive.ts pointsToEstimate: S<=3, M 4-8, L>8.
// Unestimated tasks count 1 point (they're real work, usually S-sized); the
// unestimated count and estimated-only total are printed too (ADR-0016 §10).
import postgres from "postgres";

const args = process.argv.slice(2);
const get = (flag, dflt) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : dflt; };
const WEEKS = Number(get("--weeks", 12));
const slug = v => String(v).toLowerCase().replace(/[^a-z0-9_]/g, "_");

let url = get("--db-url") ?? process.env.DATABASE_URL;
const domain = process.env.UNDERWRIGHT_HA_DOMAIN, instance = process.env.UNDERWRIGHT_HA_INSTANCE, rolePw = process.env.UNDERWRIGHT_HA_PASSWORD;
if (!url?.includes("@") || (domain && instance && rolePw && !new URL(url).password)) {
  if (domain && instance && rolePw && url) {
    const u = new URL(url);
    u.username = `uw_cp_${slug(domain)}_${slug(instance)}`;
    u.password = rolePw;
    url = u.toString();
  }
}
if (!url) { console.error("need --db-url or DATABASE_URL (member-role URL, or admin URL + UNDERWRIGHT_HA_DOMAIN/INSTANCE/PASSWORD env)"); process.exit(2); }

const sql = postgres(url, { max: 2 });
// gh-754: computation lives in src/velocity.ts (shared with the /board velocity
// panel) so both report identical numbers for the same store and window.
const { computeVelocity, formatVelocityReport } = await import("../dist/velocity.js");

// status transitions for tasks — the audit log is the source of truth.
const now = Date.now();
const since = new Date(now - WEEKS * 7 * 86400000).toISOString();
const transitions = await sql`
  SELECT entity_id AS id, action, actor, created_at
  FROM events
  WHERE entity_type='task' AND action LIKE 'status:%'
    AND created_at > ${since}::timestamptz
  ORDER BY created_at`;
const tasks = await sql`SELECT id, estimate, type, status, created_at, updated_at FROM tasks`;
const report = computeVelocity({ transitions, tasks }, { weeks: WEEKS, now });
console.log(args.includes("--json") ? JSON.stringify(report, null, 2) : formatVelocityReport(report));
await sql.end();
