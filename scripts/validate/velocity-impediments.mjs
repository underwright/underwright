#!/usr/bin/env node
// Velocity impediments probe (2026-12-31 analysis): measures the flow
// bottlenecks that starve the fleet, against the live board store.
// Read-only. Each check prints PASS/FAIL; exit 1 if any check FAILs, so the
// script doubles as the acceptance probe for the linked issues: it is
// EXPECTED to fail today (2026-12-31: 3 dispatch-ready of 392 open, 36/36
// in_review stale >7d, 190 spec-vs-cap timeout kills in 30d, blocked inflow
// 471 vs unblocked 7 in 7d, heartbeats ~96% of audit events).
//
// Usage: DATABASE_URL=postgres://member@host/db?sslmode=require \
//          node scripts/validate/velocity-impediments.mjs
//   The leader member-role URL from a member env file works, e.g.
//   (set -a; . ~/.config/underwright/leader-ha.env; node scripts/validate/velocity-impediments.mjs)
import postgres from "postgres";

const url = process.env.DATABASE_URL;
if (!url) { console.error("DATABASE_URL required"); process.exit(2); }
const sql = postgres(url, { max: 1, connect_timeout: 15, onnotice: () => {} });
const d = (n) => new Date(Date.now() - n * 86400e3);
let failures = 0;
const check = (name, ok, detail) => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: ${detail}`);
  if (!ok) failures++;
};

try {
  // 1. Dispatch feedstock: ready = open + estimate + ac_ids + no unfinished blocker.
  const [ready] = await sql`SELECT count(*)::int n FROM tasks t WHERE t.status='open' AND t.estimate<>''
    AND t.ac_ids<>'[]'::jsonb AND NOT EXISTS (SELECT 1 FROM task_dependencies dd JOIN tasks b ON b.id=dd.blocker_id
    WHERE dd.task_id=t.id AND b.status NOT IN ('done','cancelled'))`;
  const [open] = await sql`SELECT count(*)::int n FROM tasks WHERE status='open'`;
  check("dispatch-ready queue >= 20", ready.n >= 20, `${ready.n} ready of ${open.n} open`);

  // 2. Review freshness: no in_review task untouched for >7 days.
  const [rev] = await sql`SELECT count(*)::int total, count(*) FILTER (WHERE updated_at < ${d(7)})::int stale FROM tasks WHERE status='in_review'`;
  check("no in_review task stale >7d", rev.stale === 0, `${rev.stale} stale of ${rev.total} in_review`);

  // 3. Timeout integrity: no job in 30d killed by a cap below its spec budget.
  const [to] = await sql`SELECT count(*)::int n FROM jobs WHERE created_at > ${d(30)} AND outcome_reason='timeout'
    AND node_spec LIKE '{%' AND result_metadata LIKE '{%'
    AND (result_metadata::jsonb->>'timeout_ms')::bigint < (node_spec::jsonb->>'timeout_seconds')::bigint * 1000`;
  check("no timeout kill below spec budget (30d)", to.n === 0, `${to.n} jobs killed below spec budget`);

  // 4. Blocked one-way valve: unblocked >= 25% of blocked events over 7d.
  const rows = await sql`SELECT action, count(*)::int n FROM events WHERE entity_type='task'
    AND action IN ('blocked','unblocked','status:open') AND created_at > ${d(7)} GROUP BY 1`;
  const byAction = Object.fromEntries(rows.map(r => [r.action, r.n]));
  const blocked = byAction.blocked ?? 0, out = (byAction.unblocked ?? 0) + (byAction["status:open"] ?? 0);
  check("blocked outflow >= 25% of inflow (7d)", out >= blocked * 0.25, `blocked=${blocked} unblocked+reopened=${out}`);

  // 5. Audit-log composition: node heartbeats/capabilities < 50% of events (24h).
  const [ev] = await sql`SELECT count(*)::int total,
    count(*) FILTER (WHERE entity_type='node' AND action IN ('heartbeat','capabilities'))::int noise
    FROM events WHERE created_at > ${d(1)}`;
  const pct = ev.total ? Math.round(100 * ev.noise / ev.total) : 0;
  check("heartbeat noise < 50% of audit events (24h)", pct < 50, `${pct}% (${ev.noise}/${ev.total})`);

  // 6. Job reliability: failed share of finished node jobs < 25% (7d).
  const [job] = await sql`SELECT count(*) FILTER (WHERE status='done')::int done,
    count(*) FILTER (WHERE status='failed')::int failed FROM jobs WHERE created_at > ${d(7)}`;
  const tot = job.done + job.failed;
  check("job failure rate < 25% (7d)", tot === 0 || job.failed / tot < 0.25, `${job.failed} failed of ${tot} finished`);

  // 7. Agent-attributable completions visible: 'completed' events exist and
  //    velocity tooling can see them (status:done alone is sync closures).
  const [comp] = await sql`SELECT count(*) FILTER (WHERE action='completed')::int completed,
    count(*) FILTER (WHERE action='status:done' AND actor NOT LIKE 'github%')::int agent_done
    FROM events WHERE entity_type='task' AND created_at > ${d(7)}`;
  check("agent completions emit status:done (7d)", comp.completed > 0 && comp.agent_done >= comp.completed * 0.5,
    `completed=${comp.completed} agent status:done=${comp.agent_done}`);
} finally {
  await sql.end({ timeout: 5 });
}
console.log(failures ? `velocity-impediments: ${failures} FAIL` : "velocity-impediments: all PASS");
process.exit(failures ? 1 : 0);
