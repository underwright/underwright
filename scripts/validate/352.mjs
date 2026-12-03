#!/usr/bin/env node
// gh-352 post-deploy validation: per-subscriber webhook delivery lease, so
// several control-plane replicas on one store never deliver the same event
// twice and a subscriber cursor never moves backwards.
//
// Runs against the BUILT code (dist/), so it validates exactly what ships.
// No webhook is ever sent: delivery uses a stub fetch.
//
//   node scripts/validate/352.mjs              # scratch SQLite store
//   DATABASE_URL=postgres://... node scripts/validate/352.mjs --deployed
//   UNDERWRIGHT_DB=/path/underwright.db node scripts/validate/352.mjs --deployed
//
// --deployed opens TWO handles on the deployed store (two "replicas"). It
// replays up to the last 20 outbox events into a synthetic subscriber row
// `gh352-validate-<random>` and deletes that row afterwards. It creates no
// tasks and leaves real subscribers alone.
//
// Each case prints PASS/FAIL. Exit 0 = all PASS, 1 = any FAIL, 2 = INCONCLUSIVE.
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const dist = p => pathToFileURL(join(root, 'dist', p)).href;
const deployed = process.argv.includes('--deployed');

async function main() {
  if (!existsSync(join(root, 'dist', 'outbox.js'))) { console.log('INCONCLUSIVE: dist/ missing — run `npm run build` first'); return 2; }
  let SqliteStore, openStore, deliverWebhooks;
  try {
    ({ SqliteStore, openStore } = await import(dist('store.js')));
    ({ deliverWebhooks } = await import(dist('outbox.js')));
  } catch (e) { console.log(`INCONCLUSIVE: cannot load dist: ${e.message}`); return 2; }

  let dir = null; let a; let b;
  if (deployed) {
    const path = process.env.UNDERWRIGHT_DB ?? 'underwright.db';
    a = await openStore(path); b = await openStore(path);
  } else {
    dir = mkdtempSync(join(tmpdir(), 'uw-validate-352-'));
    a = new SqliteStore(join(dir, 'store.db')); b = new SqliteStore(join(dir, 'store.db'));
  }
  const subId = `gh352-validate-${randomBytes(4).toString('hex')}`;
  const results = [];
  const check = (name, ok, detail = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ` — ${detail}`}`); };
  try {
    if (typeof a.acquireOutboxLease !== 'function') { check('store exposes acquireOutboxLease (gh-352 build deployed)', false, 'method missing'); return 1; }
    if (!deployed) for (let i = 0; i < 12; i++) await a.createTask({ title: `validate-352 ${i}` });
    const head = await a.outboxHead();
    const start = Math.max(0, head - 20);
    const blank = { subscriber: subId, cursor: start, attempts: 0, next_attempt_at: null, last_status: null, last_error: null, delivered: 0, dead_lettered: 0 };

    // --- positive: two replicas, one subscriber, no duplicate event ids -------
    const expected = (await a.listOutboxEvents({ after: start, limit: 500 })).events.filter(e => e.id <= head).map(e => e.event_id);
    if (!expected.length) console.log('SKIP positive: no outbox events to replay on this store');
    else {
      // Seed the synthetic row at `start` (take and release a lease) so the
      // replicas replay only the tail, not the whole history.
      await a.acquireOutboxLease(blank, lease('seed', 0, 1_000));
      await a.releaseOutboxLease(subId, 'seed');
      const seen = []; const cursors = [];
      const fetchImpl = async (_u, init) => {
        seen.push(init.headers['x-underwright-event-id']);
        cursors.push((await a.getOutboxDelivery(subId))?.cursor ?? 0);
        await new Promise(r => setTimeout(r, 5));
        return new Response(null, { status: 204 });
      };
      const sub = { id: subId, url: 'http://validate.invalid/', events: ['*'], secret_env: null, max_attempts: 3, from: 'beginning' };
      let leasedSkips = 0;
      for (let round = 0; round < 20; round++) {
        const cur = (await a.getOutboxDelivery(subId))?.cursor ?? 0;
        if (cur >= head) break;
        const reps = await Promise.all([
          deliverWebhooks(a, [sub], { fetchImpl, owner: `${subId}-a`, batch: 3 }),
          deliverWebhooks(b, [sub], { fetchImpl, owner: `${subId}-b`, batch: 3 }),
        ]);
        leasedSkips += reps.filter(([r]) => r.reason === 'leased').length;
      }
      const got = seen.filter(id => expected.includes(id));
      check('positive: two concurrent replicas deliver each event id exactly once',
        new Set(seen).size === seen.length && got.length === expected.length,
        `${seen.length} POSTs, ${new Set(seen).size} distinct, ${got.length}/${expected.length} expected`);
      check('positive: the losing replica reports skipped/leased instead of delivering', leasedSkips > 0, 'no leased skips seen');
      check('positive: cursor never decreased during the passes', cursors.every((c, i) => i === 0 || c >= cursors[i - 1]), JSON.stringify(cursors));
    }

    // --- negative: stale/foreign holder cannot save; cursor cannot regress ---
    const st = (await a.getOutboxDelivery(subId)) ?? blank;
    const base = { ...blank, cursor: st.cursor };
    const A = lease(`${subId}-a`, 0, 1_000);
    const got = await a.acquireOutboxLease(base, A);
    check('negative: setup — replica A takes the lease', !!got && got.lease_owner === A.owner, JSON.stringify(got));
    check('negative: replica B cannot take a live foreign lease',
      (await b.acquireOutboxLease(base, lease(`${subId}-b`, 500, 5_000))) === null, 'B acquired a live lease');
    check('negative: replica B (no lease) cannot overwrite A\'s state',
      (await b.saveOutboxDelivery({ ...base, cursor: base.cursor + 1000 })) === false, 'unleased write landed');
    check('negative: holder cannot move the cursor backwards',
      base.cursor === 0 || (await a.saveOutboxDelivery({ ...base, cursor: base.cursor - 1 }, { ...A, now: iso(100) })) === false, 'regressing write landed');
    const B = lease(`${subId}-b`, 2_000, 10_000);
    const took = await b.acquireOutboxLease(base, B);
    check('positive: an expired lease is taken over by another replica', !!took && took.lease_owner === B.owner, JSON.stringify(took));
    check('negative: the stale (expired) holder cannot save after takeover',
      (await a.saveOutboxDelivery({ ...base, cursor: base.cursor + 1 }, { ...A, now: iso(2_100) })) === false, 'stale write landed');
    const final = await a.getOutboxDelivery(subId);
    check('negative: state unchanged by refused writes', final?.cursor === base.cursor && final?.lease_owner === B.owner, JSON.stringify(final));
  } catch (e) {
    console.log(`INCONCLUSIVE: ${e?.stack ?? e}`); return 2;
  } finally {
    try { await cleanup(a, subId); } catch (e) { console.log(`WARN: could not delete synthetic row ${subId}: ${e.message}`); }
    for (const s of [a, b]) try { await s.close(); } catch { /* ignore */ }
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
  return results.every(Boolean) ? 0 : 1;
}

// Lease times sit far in the future so the deployed delivery loop's real
// clock never treats these synthetic leases as expired mid-run.
const T0 = Date.parse('2099-01-01T00:00:00Z');
function iso(ms) { return new Date(T0 + ms).toISOString(); }
function lease(owner, nowMs, untilMs) { return { owner, now: iso(nowMs), until: iso(untilMs) }; }

async function cleanup(store, subId) {
  if (store.sql) await store.sql`DELETE FROM outbox_deliveries WHERE subscriber=${subId}`;
  else if (store.db) store.db.prepare('DELETE FROM outbox_deliveries WHERE subscriber=?').run(subId);
}

process.exit(await main());
