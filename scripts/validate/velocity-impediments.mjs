#!/usr/bin/env node
// Velocity impediments probe.
// Checks 1–7 are the read-only board probe from PR #792 (not on main at the
// gh-800 branch point). Check 8 is gh-800: no (node, harness, signature)
// triple exceeds two identical environment failures in a rolling 30d window.
// Checks 9–10 are gh-802: rolling 7d lease_lost share < 2% of finished node
// jobs, and zero empty-result failed node jobs over 7d.
// The live board is expected to FAIL historical checks today — the fixes stop
// new occurrences, they do not rewrite history.
//
// Read-only. Each check prints PASS/FAIL; exit 1 if any check FAILs.
//
// Usage: DATABASE_URL=postgres://member@host/db?sslmode=require \
//          node scripts/validate/velocity-impediments.mjs
//   The leader member-role URL from a member env file works, e.g.
//   (set -a; . ~/.config/underwright/leader-ha.env; node scripts/validate/velocity-impediments.mjs)
// Requires `npm run build` so checks 8–10 can import dist/{error-signature,lease-lost}.js.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import postgres from "postgres";

const root = fileURLToPath(new URL("../../", import.meta.url));
const sigMod = join(root, "dist", "error-signature.js");
const leaseLostMod = join(root, "dist", "lease-lost.js");
if (!existsSync(sigMod) || !existsSync(leaseLostMod)) {
  console.error("INCONCLUSIVE: dist/{error-signature,lease-lost}.js missing — run `npm run build` first");
  process.exit(2);
}
const { countSignatureRepeats, SIGNATURE_TRIP } = await import(pathToFileURL(sigMod).href);
const { evaluateLeaseLostWindow, LEASE_LOST_MAX_SHARE } = await import(pathToFileURL(leaseLostMod).href);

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

  // 8. gh-800: identical env signatures on one (node, harness) stay at or
  //    under two failures in the rolling 30d window. Counts raw job results
  //    (not the breaker table) so history still fails the probe.
  const failed = await sql`SELECT target_node_id, agent_id, result, finished_at FROM jobs
    WHERE type='node' AND status='failed' AND finished_at > ${d(30)}`;
  const repeats = countSignatureRepeats(failed.map(j => ({
    node_id: j.target_node_id == null ? null : String(j.target_node_id),
    harness: String(j.agent_id ?? "").split("@")[0],
    result: j.result == null ? null : String(j.result),
    finished_at: j.finished_at instanceof Date ? j.finished_at.toISOString() : (j.finished_at ? String(j.finished_at) : null),
  })));
  const over = repeats.filter(r => r.count > SIGNATURE_TRIP);
  const detail = over.length
    ? over.slice(0, 8).map(r => `${r.label} x${r.count} (${r.harness}@${r.node_id})`).join("; ")
    : `0 of ${repeats.length} signatures over ${SIGNATURE_TRIP}`;
  check(`no (node, harness, signature) over ${SIGNATURE_TRIP} failures (30d)`, over.length === 0, detail);

  // 9–10. gh-802: rolling 7d lease_lost share < 2% of finished node jobs and
  //       zero empty-result failed node jobs (daemon drain + sweeper snapshots).
  const finished7d = await sql`SELECT status, outcome_reason, result, target_node_id FROM jobs
    WHERE type='node' AND status IN ('done','failed') AND finished_at > ${d(7)}`;
  const ll = evaluateLeaseLostWindow(finished7d);
  const topNodes = ll.by_node.slice(0, 5).map(n => `${n.node_id}=${n.lease_lost}/${n.finished}`).join(", ");
  check(
    `lease_lost share < ${Math.round(LEASE_LOST_MAX_SHARE * 100)}% of finished node jobs (7d)`,
    ll.share_ok,
    `${(ll.lease_lost_share * 100).toFixed(2)}% (${ll.lease_lost}/${ll.finished}${topNodes ? `; nodes: ${topNodes}` : ""})`,
  );
  check(
    "no empty-result failed node jobs (7d)",
    ll.empty_ok,
    `${ll.empty_result_failed} empty-result of ${ll.failed} failed`,
  );
} finally {
  await sql.end({ timeout: 5 });
}
console.log(failures ? `velocity-impediments: ${failures} FAIL` : "velocity-impediments: all PASS");
process.exit(failures ? 1 : 0);
