#!/usr/bin/env node
// gh-224 post-deploy validation: double-encoded JSONB string scalars in
// tasks.ac_ids, tasks.ownership, evidence.ac_ids must not survive PgStore
// connect (repair is idempotent), reads must normalize legacy rows, and
// complete_task must work — while still refusing unproven ac_ids.
// Runs against the BUILT store (dist/) on the deployed Postgres, so it
// validates exactly what ships. Exit 0 PASS / 1 FAIL / 2 INCONCLUSIVE.
//   DATABASE_URL=postgres://... node scripts/validate/224.mjs
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const dist = join(root, 'dist', 'pstore.js');
const url = process.env.DATABASE_URL;

function preflight() {
  if (!existsSync(dist)) return 'dist/pstore.js missing — run `npm run build` first';
  if (!url) return 'DATABASE_URL is required (the deployed Postgres store)';
  return null;
}

const doubleEncode = (v) => JSON.stringify(JSON.stringify(v));
const results = [];
const check = (name, ok, detail) => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ` — ${detail}`}`); };

async function main() {
  const why = preflight();
  if (why) { console.log(`INCONCLUSIVE: ${why}`); return 2; }
  let PgStore, postgres;
  try {
    ({ PgStore } = await import(pathToFileURL(dist).href));
    ({ default: postgres } = await import('postgres'));
  } catch (e) { console.log(`INCONCLUSIVE: cannot load store: ${e.message}`); return 2; }

  const sql = postgres(url);
  const ids = [];
  const cleanup = async () => {
    for (const id of ids) {
      for (const t of ['claims', 'evidence', 'task_ledger', 'artifacts', 'messages', 'watches', 'locks', 'task_dependencies'])
        await sql.unsafe(`DELETE FROM ${t} WHERE ${t === 'task_dependencies' ? 'task_id' : 'task_id'}=$1`, [id]).catch(() => {});
      await sql.unsafe('DELETE FROM events WHERE entity_id=$1', [id]).catch(() => {});
      await sql.unsafe('DELETE FROM tasks WHERE id=$1', [id]).catch(() => {});
    }
  };

  try {
    // Seed the legacy shape, then connect — repair must unwrap it.
    const store1 = await PgStore.connect(url);
    const t = await store1.createTask({ title: 'validate-224', ac_ids: ['v-ac-1'], estimate: 'S', type: 'bug' });
    ids.push(t.id);
    await store1.claimTask(t.id, 'validate-224');
    await store1.reportEvidence({ task_id: t.id, agent_id: 'validate-224', kind: 'test_run', exit_code: 0, ac_ids: ['v-ac-1'] });
    await sql.unsafe('UPDATE tasks SET ac_ids=$1::jsonb, ownership=$2::jsonb WHERE id=$3',
      [doubleEncode(['v-ac-1']), doubleEncode({ paths: [] }), t.id]);
    await sql.unsafe('UPDATE evidence SET ac_ids=$1::jsonb WHERE task_id=$2', [doubleEncode(['v-ac-1']), t.id]);
    await store1.close();

    const store = await PgStore.connect(url); // repair runs here
    try {
      const strings = await sql.unsafe(
        "SELECT 'tasks.ac_ids' AS col, COUNT(*) AS n FROM tasks WHERE jsonb_typeof(ac_ids)='string' " +
        "UNION ALL SELECT 'tasks.ownership', COUNT(*) FROM tasks WHERE jsonb_typeof(ownership)='string' " +
        "UNION ALL SELECT 'evidence.ac_ids', COUNT(*) FROM evidence WHERE jsonb_typeof(ac_ids)='string'");
      const bad = strings.filter((r) => Number(r.n) > 0);
      check('positive: no JSONB string scalars remain in tasks.ac_ids, tasks.ownership, evidence.ac_ids',
        bad.length === 0, bad.map((r) => `${r.col}=${r.n}`).join(', '));

      const got = await store.getTask(t.id);
      check('positive: legacy task reads back normalized ac_ids/ownership',
        Array.isArray(got?.ac_ids) && got.ac_ids.includes('v-ac-1') && typeof got?.ownership === 'object' && got.ownership !== null,
        JSON.stringify({ ac_ids: got?.ac_ids, ownership: got?.ownership }));

      const done = await store.completeTask(t.id, 'validate-224');
      check('positive: complete_task succeeds on a repaired legacy row',
        !done.error && done.completed === t.id, JSON.stringify(done));

      const u = await store.createTask({ title: 'validate-224-negative', ac_ids: ['v-ac-neg'], estimate: 'S', type: 'bug' });
      ids.push(u.id);
      const refused = await store.completeTask(u.id, 'validate-224');
      check('negative: complete_task still refused for an unproven ac_id',
        !!refused.error && /unproven|no evidence/.test(refused.error), JSON.stringify(refused));
    } finally { await store.close(); }
  } catch (e) {
    console.log(`INCONCLUSIVE: ${e?.stack ?? e}`); return 2;
  } finally {
    await cleanup().catch(() => {});
    await sql.end().catch(() => {});
  }
  return results.every(Boolean) ? 0 : 1;
}

process.exit(await main());
