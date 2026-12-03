#!/usr/bin/env node
// gh-407 validation: positive (mirror posts status+digest as JSON through the
// repo-owned watch script) and negative (old unknown-subcommand silent-success
// path now exits non-zero; induced gh failure is surfaced). Uses a temp board
// and a fake `gh` executable — no real GitHub calls.
import { spawnSync, execSync } from "node:child_process";
import { mkdtempSync, writeFileSync, chmodSync, readFileSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(root, "dist", "cli.js");
const results = [];
function check(name, pass, detail = "") {
  results.push({ name, pass });
  console.log(`${pass ? "PASS" : "FAIL"}: ${name}${detail ? " — " + detail : ""}`);
}

if (!existsSync(cli)) { console.error("run npm run build first"); process.exit(1); }

const tmp = mkdtempSync(join(tmpdir(), "gh407-"));
const db = join(tmp, "board.db");
const commentsFile = join(tmp, "comments.log");
writeFileSync(commentsFile, "");

// --- fake gh ---
const binDir = join(tmp, "bin");
mkdirSync(binDir);
const fakeGh = join(binDir, "gh");
writeFileSync(fakeGh, `#!/usr/bin/env node
const args = process.argv.slice(2).join(" ");
let body = "";
process.stdin.on("data", d => body += d);
process.stdin.on("end", () => {
  if (process.env.FAKE_GH_FAIL === "1") { console.error("induced gh failure"); process.exit(42); }
  const fs = require("fs");
  if (args.startsWith("issue list")) { console.log("[]"); process.exit(0); }
  if (args.startsWith("issue create")) { console.log("https://github.com/org/repo/issues/77"); process.exit(0); }
  if (args.startsWith("issue comment")) {
    fs.appendFileSync(process.env.COMMENTS_FILE, "---COMMENT---\\n" + body);
    process.exit(0);
  }
  process.exit(0);
});
`);
chmodSync(fakeGh, 0o755);

const env = {
  ...process.env,
  UNDERWRIGHT_DB: db,
  PATH: `${binDir}:${process.env.PATH}`,
  COMMENTS_FILE: commentsFile,
};

function run(args, extraEnv = {}) {
  return spawnSync(process.execPath, [cli, ...args], {
    encoding: "utf8",
    env: { ...env, ...extraEnv },
    timeout: 60000,
  });
}

// Seed a task linked to issue 100 via a small node script using dist store
const seedScript = join(tmp, "seed.mjs");
writeFileSync(seedScript, `
import { SqliteStore } from ${JSON.stringify("file://" + join(root, "dist", "store.js"))};
const store = new SqliteStore(${JSON.stringify(db)});
await store.createTask({
  id: "gh-100", title: "Mirror validation", spec_ref: "https://github.com/org/repo/issues/100",
  ac_ids: ["a"], type: "feature", estimate: "S",
});
await store.setTaskStatus("gh-100", "in_review", "validator");
await store.close();
`);
const seed = spawnSync(process.execPath, [seedScript], { encoding: "utf8", env });
if (seed.status !== 0) {
  check("seed board", false, (seed.stderr || seed.stdout || "").slice(0, 300));
  finish();
}

// First mirror tick initializes cursor at head — no comments yet, since the
// lifecycle event happened before the subscriber existed. So: run one tick to
// initialize, then add a new status event and tick again.
function tick(extraEnv = {}) {
  return spawnSync(process.execPath, [join(root, "scripts", "uw-watch-github-mirror.mjs"), "--repo", "org/repo"], {
    encoding: "utf8",
    env: { ...env, ...extraEnv },
    timeout: 90000,
  });
}

// policy: default enabled. First tick initializes.
const t1 = tick();
let watchJson1 = null;
try { watchJson1 = JSON.parse(t1.stdout); } catch { /* fail below */ }
// Add a new status event after init.
writeFileSync(seedScript, `
import { SqliteStore } from ${JSON.stringify("file://" + join(root, "dist", "store.js"))};
const store = new SqliteStore(${JSON.stringify(db)});
await store.setTaskStatus("gh-100", "blocked", "validator");
await store.close();
`);
spawnSync(process.execPath, [seedScript], { encoding: "utf8", env });

// POSITIVE 1: watch script runs both commands, exits 0, emits parseable JSON.
const t2 = tick();
let watchJson = null;
try { watchJson = JSON.parse(t2.stdout); } catch { /* fail below */ }
check(
  "positive: watch script exits 0 and emits parseable JSON",
  t2.status === 0 && watchJson?.ok === true,
  `exit=${t2.status} ${(t2.stderr || "").slice(0, 200)}`,
);

// POSITIVE 2: a status comment for gh-100 blocked reached the fake gh.
const comments = readFileSync(commentsFile, "utf8");
check(
  "positive: status comment posted for task lifecycle event",
  comments.includes("Underwright status") && comments.includes("blocked") && comments.includes("gh-100"),
  "",
);

// POSITIVE 3: a digest comment was posted too.
check(
  "positive: board digest comment posted on first due tick",
  watchJson1?.digest?.posted === true && comments.includes("Board digest"),
  `digest=${JSON.stringify(watchJson1?.digest).slice(0, 200)}`,
);

// POSITIVE 4: immediate second tick does NOT repost digest (not_due) and does not duplicate the status comment.
const before = comments.split("---COMMENT---").length;
const t3 = tick();
let watchJson3 = null;
try { watchJson3 = JSON.parse(t3.stdout); } catch { /* */ }
const after = readFileSync(commentsFile, "utf8").split("---COMMENT---").length;
check(
  "positive: repeat tick is idempotent (digest not_due, no duplicate comments)",
  watchJson3?.digest?.due === false && after === before,
  `digest=${JSON.stringify(watchJson3?.digest).slice(0, 160)} comments ${before}->${after}`,
);

// NEGATIVE 1: unknown github subcommand exits non-zero (old silent-success bug).
const bad = run(["github", "bogus", "--repo", "org/repo"]);
check(
  "negative: unknown github subcommand exits non-zero",
  bad.status !== 0,
  `exit=${bad.status}`,
);

// NEGATIVE 2: induced gh failure is surfaced by the watch script (exit 1, failure recorded).
// Seed a fresh pending event first, otherwise the mirror never calls gh and
// there is nothing to fail.
writeFileSync(seedScript, `
import { SqliteStore } from ${JSON.stringify("file://" + join(root, "dist", "store.js"))};
const store = new SqliteStore(${JSON.stringify(db)});
await store.createTask({
  id: "gh-101", title: "Negative validation", spec_ref: "https://github.com/org/repo/issues/101",
  ac_ids: ["a"], type: "feature", estimate: "S",
});
await store.claimTask("gh-101", "validator");
await store.close();
`);
const neg2seed = spawnSync(process.execPath, [seedScript], { encoding: "utf8", env });
if (neg2seed.status !== 0) check("negative-2 seed", false, (neg2seed.stderr || "").slice(0, 300));
const t4 = tick({ FAKE_GH_FAIL: "1" });
let watchJson4 = null;
try { watchJson4 = JSON.parse(t4.stdout); } catch { /* */ }
check(
  "negative: induced gh failure surfaces (watch exits non-zero with failure list)",
  t4.status !== 0 && Array.isArray(watchJson4?.failures) && watchJson4.failures.length > 0,
  `exit=${t4.status} failures=${JSON.stringify(watchJson4?.failures)}`,
);

// NEGATIVE 3: a failed status comment is retried, not skipped — clear the failure
// and confirm a retry happens only if there is a pending event. (Cursor stays put
// on failure, so no loss.) We assert the cursor semantics indirectly: after the
// failed run, comments.log did not gain entries beyond what success already wrote.
check(
  "negative: induced failure wrote no new comments",
  readFileSync(commentsFile, "utf8").split("---COMMENT---").length === after,
  "",
);

function finish() {
  const failed = results.filter(r => !r.pass);
  console.log(failed.length ? `\n${failed.length} FAILURES` : "\nALL PASS");
  process.exit(failed.length ? 1 : 0);
}
finish();
