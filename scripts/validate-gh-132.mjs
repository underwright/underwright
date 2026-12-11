#!/usr/bin/env node
// gh-132 post-deploy validation: releasing a claim must not reopen a task whose
// status was moved off 'claimed' (blocked/in_review/done), and the dispatcher must
// never hand out a blocked task. Runs against a throwaway SQLite store built from
// dist/ (run `npm run build` first). Set DATABASE_URL to also check PostgreSQL.
// Exits non-zero on any FAIL.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../dist/store.js";
import { PgStore } from "../dist/pstore.js";

const dir = mkdtempSync(join(tmpdir(), "uw-validate-132-"));
const policy = join(dir, "policy.json");
writeFileSync(policy, JSON.stringify({
  dod: { default: { evidence: ["test_run"] } }, enforcement: "observe",
  dispatcher: { enabled: true, max_tasks_per_agent: 0, idle_minutes: 0 },
}));
process.env.UNDERWRIGHT_POLICY = policy;

let failed = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : ` ${detail}`}`);
  if (!ok) failed++;
};
const ready = (s, title, extra = {}) =>
  s.createTask({ title, ac_ids: ["ac"], type: "feature", estimate: "S", severity: "normal", ...extra });

async function run(label, store) {
  try {
    // Positive: non-claimed statuses survive release.
    for (const status of ["blocked", "in_review", "done"]) {
      const t = await ready(store, `keep-${status}`);
      await store.claimTask(t.id, "v-A");
      await store.setTaskStatus(t.id, status, "v-A");
      await store.releaseTask(t.id, "v-A");
      const got = await store.getTask(t.id);
      check(`[${label}] release keeps ${status}`, got.status === status && !got.claim, `got status=${got.status}`);
    }
    // Positive: dispatcher skips the blocked task on a later release.
    const stuck = await ready(store, "stuck", { priority: 0 });
    await store.claimTask(stuck.id, "v-A");
    await store.setTaskStatus(stuck.id, "blocked", "v-A");
    await store.releaseTask(stuck.id, "v-A");
    const other = await ready(store, "other", { priority: 1 });
    await store.claimTask(other.id, "v-B");
    const r = await store.releaseTask(other.id, "v-B");
    const s = await store.getTask(stuck.id);
    check(`[${label}] dispatcher skips blocked task`, !r.dispatched && s.status === "blocked" && !s.claim,
      `dispatched=${JSON.stringify(r.dispatched)} status=${s.status}`);
    // Negative: an ordinary claimed task still reopens on release.
    const plain = await ready(store, "plain", { priority: 9 });
    await store.claimTask(plain.id, "v-C");
    await store.releaseTask(plain.id, "v-C");
    const p = await store.getTask(plain.id);
    check(`[${label}] claimed task still reopens on release`, p.status === "open" && !p.claim,
      `status=${p.status}`);
    // Negative: release by a non-owner is still refused.
    const owned = await ready(store, "owned", { priority: 9 });
    await store.claimTask(owned.id, "v-D");
    const denied = await store.releaseTask(owned.id, "intruder");
    check(`[${label}] non-owner release refused`, Boolean(denied.error), JSON.stringify(denied));
  } finally {
    await store.close();
  }
}

try {
  await run("sqlite", new SqliteStore(join(dir, "store.db")));
  if (process.env.DATABASE_URL) await run("postgres", await PgStore.connect(process.env.DATABASE_URL));
  else console.log("SKIP [postgres] DATABASE_URL not set");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log(failed ? `${failed} check(s) FAILED` : "all checks PASSED");
process.exit(failed ? 1 : 0);
