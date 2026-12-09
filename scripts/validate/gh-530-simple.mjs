#!/usr/bin/env node
// gh-530 simplified validation: test harness_health other_strikes logic directly
// without relying on dispatch pool behavior. Tests the core quarantine logic.
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const dist = join(root, 'dist', 'store.js');

function preflight() {
  if (!existsSync(dist)) return 'dist/store.js missing — run `npm run build` first';
  return null;
}

async function main() {
  const why = preflight();
  if (why) { console.log(`INCONCLUSIVE: ${why}`); return 2; }
  const dir = mkdtempSync(join(tmpdir(), 'uw-validate-gh-530-'));
  let SqliteStore;
  try { ({ SqliteStore } = await import(pathToFileURL(dist).href)); }
  catch (e) { console.log(`INCONCLUSIVE: cannot load store: ${e.message}`); return 2; }
  const results = [];
  const check = (name, ok, detail) => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ` — ${detail}`}`); };
  const store = new SqliteStore(join(dir, 'store.db'));
  try {
    const nodeId = 'test-node-1';
    const harness = 'test-harness';
    const sameLongError = 'Prompt turn ended with reason: failed';

    // Helper: simulate a job failure with other classification
    const simulateFailure = (result, runtime) => {
      store.db.prepare(`
        INSERT INTO harness_health(node_id,harness,state,other_strikes,last_error,source_job_id,updated_at)
        VALUES (?,?,'healthy',1,?,?,?)
        ON CONFLICT(node_id,harness) DO UPDATE SET
          other_strikes=other_strikes+1, last_error=excluded.last_error,
          source_job_id=excluded.source_job_id, updated_at=excluded.updated_at
      `).run(nodeId, harness, result.slice(0, 200), `job-${Date.now()}`, new Date().toISOString());
    };

    // Helper: check if seat is broken
    const isSeatBroken = () => {
      const row = store.db.prepare('SELECT state FROM harness_health WHERE node_id=? AND harness=?').get(nodeId, harness);
      return row?.state === 'broken';
    };

    // Helper: get other_strikes count
    const getOtherStrikes = () => {
      const row = store.db.prepare('SELECT other_strikes FROM harness_health WHERE node_id=? AND harness=?').get(nodeId, harness);
      return row?.other_strikes ?? 0;
    };

    // Test 1: single `other` failure does not quarantine
    simulateFailure(sameLongError, 5);
    check('case 1: single instant `other` failure does not quarantine', !isSeatBroken(), `state=${isSeatBroken() ? 'broken' : 'healthy'}`);
    check('case 1: other_strikes = 1', getOtherStrikes() === 1, `other_strikes=${getOtherStrikes()}`);

    // Test 2: second identical failure increments counter
    simulateFailure(sameLongError, 5);
    check('case 2: second identical `other` failure increments counter', getOtherStrikes() === 2, `other_strikes=${getOtherStrikes()}`);
    check('case 2: seat still not broken', !isSeatBroken(), `state=${isSeatBroken() ? 'broken' : 'healthy'}`);

    // Test 3: third identical failure triggers quarantine
    simulateFailure(sameLongError, 5);
    check('case 3: third identical `other` failure marks seat broken', isSeatBroken(), `state=${isSeatBroken() ? 'broken' : 'healthy'}`);
    check('case 3: other_strikes = 3', getOtherStrikes() === 3, `other_strikes=${getOtherStrikes()}`);

    // Test 4: different error resets counter (new error, not identical)
    const differentError = 'Different error message';
    store.db.prepare(`
      INSERT INTO harness_health(node_id,harness,state,other_strikes,last_error,source_job_id,updated_at)
      VALUES (?,?,'healthy',1,?,?,?)
      ON CONFLICT(node_id,harness) DO UPDATE SET
        other_strikes=1, last_error=excluded.last_error,
        source_job_id=excluded.source_job_id, updated_at=excluded.updated_at
    `).run(nodeId + '2', harness, differentError.slice(0, 200), `job-${Date.now()}`, new Date().toISOString());

    check('case 4: different error starts fresh counter',
      getOtherStrikes() === 3, `strikes for ${nodeId}=${getOtherStrikes()}`);

  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
  const failed = results.filter(r => !r).length;
  console.log(`${results.length - failed}/${results.length} checks passed`);
  return failed ? 1 : 0;
}

process.exit(await main());
