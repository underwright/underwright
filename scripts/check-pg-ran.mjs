#!/usr/bin/env node
// gh-28: prove the Postgres suites executed instead of silently skipping.
//
// Reads the vitest JSON report written by `npm run test:pg` and fails when:
//   - the report is missing or unreadable,
//   - any test was skipped, pending or todo (pg gates are skipIf(!DATABASE_URL)),
//   - any test failed,
//   - no test passed, or an expected file is absent / has zero passes.
//
// Usage: node scripts/check-pg-ran.mjs [pg-results.json]
// Prints one PASS/FAIL line per check and exits 1 on any FAIL.
import { readFileSync } from "node:fs";
import { basename } from "node:path";

export const PG_TEST_FILES = [
  "test/store.test.ts",
  "test/dispatcher.test.ts",
  "test/dependencies.test.ts",
  "test/digest.test.ts",
  "test/lease-sweeper.test.ts",
  "test/speckit.test.ts",
  "test/webhook.test.ts",
  "test/node-postgres.test.ts",
  "test/outbox.test.ts",
  "test/starvation.test.ts",
  "test/groom.test.ts",
  "test/worker-scope.test.ts",
];

export function checkReport(report, expectedFiles = PG_TEST_FILES) {
  const results = [];
  const ok = (name, pass, detail) => results.push({ name, pass, detail });
  const files = report.testResults ?? [];
  const byFile = new Map(files.map((f) => [basename(f.name), f]));
  let skipped = 0;
  let failed = 0;
  let passed = 0;
  for (const f of files) {
    for (const a of f.assertionResults ?? []) {
      if (a.status === "passed") passed++;
      else if (a.status === "failed") failed++;
      else skipped++; // skipped | pending | todo | disabled
    }
  }
  ok("no skipped/pending/todo tests", skipped === 0, `${skipped} not executed`);
  ok("no failed tests", failed === 0, `${failed} failed`);
  ok("at least one test passed", passed > 0, `${passed} passed`);
  for (const path of expectedFiles) {
    const f = byFile.get(basename(path));
    const p = (f?.assertionResults ?? []).filter((a) => a.status === "passed").length;
    ok(`${path} ran`, !!f && p > 0, f ? `${p} passed` : "missing from report");
  }
  return results;
}

const isMain = process.argv[1] && import.meta.url.endsWith(basename(process.argv[1]));
if (isMain) {
  const path = process.argv[2] ?? "pg-results.json";
  let report;
  try {
    report = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    console.log(`FAIL read ${path}: ${err.message}`);
    process.exit(1);
  }
  const results = checkReport(report);
  for (const r of results) console.log(`${r.pass ? "PASS" : "FAIL"} ${r.name} (${r.detail})`);
  const bad = results.filter((r) => !r.pass).length;
  if (bad) {
    console.log(`check-pg-ran: ${bad} check(s) failed — Postgres suites did not fully execute. Is DATABASE_URL set?`);
    process.exit(1);
  }
  console.log("check-pg-ran: all Postgres suites executed");
}
