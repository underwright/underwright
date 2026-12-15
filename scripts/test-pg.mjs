#!/usr/bin/env node
// gh-28: `npm run test:pg` — run every pg-gated suite (discovered by
// scripts/pg-test-files.mjs) serially against DATABASE_URL, then prove with
// check-pg-ran that each one executed instead of skipping.
//
// Safety (gh-397): point DATABASE_URL / UNDERWRIGHT_TEST_DATABASE_URL only at a
// throwaway database (the CI service container). connectFreshPg truncates
// every public table.
import { spawnSync } from "node:child_process";
import { discoverPgTestFiles } from "./pg-test-files.mjs";

const files = discoverPgTestFiles();
console.log(`test:pg: ${files.length} pg-gated suites\n  ${files.join("\n  ")}`);
const out = process.env.PG_RESULTS ?? "pg-results.json";
const npx = process.platform === "win32" ? "npx.cmd" : "npx";
const vitest = spawnSync(
  npx,
  ["vitest", "run", ...files, "--no-file-parallelism", "--reporter=default", "--reporter=json", `--outputFile.json=${out}`],
  { stdio: "inherit" },
);
const check = spawnSync(process.execPath, ["scripts/check-pg-ran.mjs", out], { stdio: "inherit" });
process.exit(vitest.status || check.status || (vitest.error || check.error ? 1 : 0));
