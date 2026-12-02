import { expect, it } from 'vitest';
import postgres from 'postgres';
import { PgStore } from '../src/pstore.js';

// gh-224: double-encoded JSONB string scalars (sqlite→pg migration residue and
// the pre-fix updateTask) must never reach the store again, must be repaired
// at connect, and must still read correctly for legacy rows.
// A dedicated test database is required: never point fixtures at a production store.
const URL = process.env.UNDERWRIGHT_TEST_DATABASE_URL;

/** Wrap v in a JSONB string scalar — the legacy double-encoded shape. */
const doubleEncode = (v: unknown) => JSON.stringify(JSON.stringify(v));

it.skipIf(!URL)('gh-224 write-no-double-encode: updateTask stores real JSONB; getTask normalizes ownership', async () => {
  const sql = postgres(URL!);
  const store = await PgStore.connect(URL!);
  try {
    const t: any = await store.createTask({ title: 'gh-224-jsonb', ac_ids: ['a1'], ownership: { paths: ['src/x'] } });
    const updated: any = await store.updateTask(t.id, { ac_ids: ['a1', 'a2'] }, 'test');
    expect(updated.error).toBeUndefined();
    const [row] = await sql.unsafe('SELECT jsonb_typeof(ac_ids) AS a, jsonb_typeof(ownership) AS o FROM tasks WHERE id=$1', [t.id]);
    expect(row.a).toBe('array');
    expect(row.o).toBe('object');

    // Legacy rows still read correctly: ownership string scalars are parsed
    // so claim-time path locks apply (gh-224 ownership-normalize).
    await sql.unsafe('UPDATE tasks SET ownership=$1::jsonb WHERE id=$2', [doubleEncode({ paths: ['src/y'] }), t.id]);
    const got: any = await store.getTask(t.id);
    expect(got.ownership).toEqual({ paths: ['src/y'] });
    await sql.unsafe("UPDATE tasks SET ownership='{}'::jsonb WHERE id=$1", [t.id]);
  } finally { await store.close(); await sql.end(); }
});

it.skipIf(!URL)('gh-224 data-repair: connect unwraps string scalars idempotently; unparseable values are logged, not fatal', async () => {
  const sql = postgres(URL!);
  const first = await PgStore.connect(URL!);
  let tid = '';
  try {
    const t: any = await first.createTask({ title: 'gh-224-repair', ac_ids: ['r1'] });
    tid = t.id;
    await first.reportEvidence({ task_id: tid, agent_id: 'test', kind: 'test_run', exit_code: 0, ac_ids: ['r1'] });
    await sql.unsafe('UPDATE tasks SET ac_ids=$1::jsonb, ownership=$2::jsonb WHERE id=$3',
      [doubleEncode(['r1']), doubleEncode({ paths: [] }), tid]);
    await sql.unsafe('UPDATE evidence SET ac_ids=$1::jsonb WHERE task_id=$2', [doubleEncode(['r1']), tid]);
    await first.close();

    const second = await PgStore.connect(URL!); // repair runs at connect
    try {
      const [row] = await sql.unsafe('SELECT jsonb_typeof(ac_ids) AS a, jsonb_typeof(ownership) AS o, ac_ids FROM tasks WHERE id=$1', [tid]);
      expect(row.a).toBe('array');
      expect(row.o).toBe('object');
      expect(row.ac_ids).toEqual(['r1']);
      const ev = await sql.unsafe('SELECT jsonb_typeof(ac_ids) AS t FROM evidence WHERE task_id=$1', [tid]);
      expect(ev.every((r: any) => r.t === 'array')).toBe(true);
    } finally { await second.close(); }

    // Idempotent: a second repair pass is a no-op.
    const third = await PgStore.connect(URL!);
    await third.close();
    const [again] = await sql.unsafe('SELECT jsonb_typeof(ac_ids) AS a FROM tasks WHERE id=$1', [tid]);
    expect(again.a).toBe('array');

    // Unparseable string scalars warn and survive — connect must not crash.
    await sql.unsafe('UPDATE tasks SET ownership=$1::jsonb WHERE id=$2', [JSON.stringify('not json {{{'), tid]);
    const fourth = await PgStore.connect(URL!);
    await fourth.close();
    const [bad] = await sql.unsafe('SELECT jsonb_typeof(ownership) AS o FROM tasks WHERE id=$1', [tid]);
    expect(bad.o).toBe('string');
    await sql.unsafe("UPDATE tasks SET ownership='{}'::jsonb WHERE id=$1", [tid]);
  } finally {
    if (tid) await sql.unsafe("UPDATE tasks SET ownership='{}'::jsonb, ac_ids='[]'::jsonb WHERE id=$1", [tid]);
    await sql.end();
  }
});

it.skipIf(!URL)('gh-224 complete-regression: complete_task works on legacy double-encoded rows and is refused without evidence', async () => {
  const sql = postgres(URL!);
  const store = await PgStore.connect(URL!);
  try {
    const t: any = await store.createTask({ title: 'gh-224-complete', ac_ids: ['c1', 'c2'], estimate: 'S', type: 'bug' });
    await store.claimTask(t.id, 'test');
    await store.reportEvidence({ task_id: t.id, agent_id: 'test', kind: 'test_run', exit_code: 0, ac_ids: ['c1', 'c2'] });
    // Re-create the legacy shape on both columns after the fact.
    await sql.unsafe('UPDATE tasks SET ac_ids=$1::jsonb WHERE id=$2', [doubleEncode(['c1', 'c2']), t.id]);
    await sql.unsafe('UPDATE evidence SET ac_ids=$1::jsonb WHERE task_id=$2', [doubleEncode(['c1', 'c2']), t.id]);
    const done: any = await store.completeTask(t.id, 'test');
    expect(done.error).toBeUndefined();
    expect(done.completed).toBe(t.id);

    const u: any = await store.createTask({ title: 'gh-224-unproven', ac_ids: ['u1'], estimate: 'S', type: 'bug' });
    await sql.unsafe('UPDATE tasks SET ac_ids=$1::jsonb WHERE id=$2', [doubleEncode(['u1']), u.id]);
    const refused: any = await store.completeTask(u.id, 'test');
    expect(refused.error).toMatch(/unproven|no evidence/);
  } finally { await store.close(); await sql.end(); }
});
