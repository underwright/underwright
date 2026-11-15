#!/usr/bin/env node
// gh-62 post-deploy validation: board→GitHub status comments + digests.
// Drives the real `underwright github status|digest` CLI (dist/cli.js) against
// a throwaway SQLite board, with a stub `gh` on PATH that records comments to
// a JSON file. No GitHub credentials, no shared board, no real issue touched.
//   positive: an agent status change posts exactly one marker-tagged comment
//             naming the transition; re-running is idempotent.
//   positive: a forced digest posts a "Board digest" with the AC summary.
//   negative: a change made by the github-webhook actor is not echoed back.
//   negative: --dry-run publishes nothing.
//   negative: an injected/invalid --repo is rejected with a non-zero exit.
// Requirements: Node 18+, `npm run build` first. Prints PASS/FAIL per case,
// exits non-zero on any failure. Teardown: removes its temp dir.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(root, "dist", "cli.js");
const dir = mkdtempSync(join(tmpdir(), "uw-validate-62-"));
const db = join(dir, "board.db");
const remote = join(dir, "comments.json");
const repo = "example-org/example-repo";
writeFileSync(remote, "[]");
writeFileSync(join(dir, "no-policy.json"), JSON.stringify({ schema_version: 1 }));
// Stub gh: `gh api --paginate ...` lists comments, `gh api --method POST ... --input -` appends.
writeFileSync(join(dir, "gh"), `#!${process.execPath}
const fs = require("node:fs");
const file = ${JSON.stringify(remote)};
const rows = JSON.parse(fs.readFileSync(file, "utf8"));
const args = process.argv.slice(2);
if (args.includes("--paginate")) { console.log(JSON.stringify([rows])); }
else {
  let input = "";
  process.stdin.on("data", c => { input += c; });
  process.stdin.on("end", () => { rows.push({ endpoint: args.find(a => a.startsWith("repos/")), ...JSON.parse(input) }); fs.writeFileSync(file, JSON.stringify(rows)); console.log("{}"); });
}
`, { mode: 0o755 });

const env = { ...process.env, UNDERWRIGHT_DB: db, UNDERWRIGHT_POLICY: join(dir, "no-policy.json"), PATH: `${dir}:${process.env.PATH}` };
const uw = (...args) => spawnSync(process.execPath, [cli, ...args], { env, encoding: "utf8" });
const json = (r) => { try { return JSON.parse(r.stdout); } catch { return null; } };
const comments = () => JSON.parse(readFileSync(remote, "utf8"));

const results = [];
const check = (name, ok, detail = "") => {
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

try {
  const { SqliteStore } = await import(join(root, "dist", "store.js"));
  const withStore = (fn) => { const s = new SqliteStore(db); try { return fn(s); } finally { s.close(); } };
  withStore(s => s.createTask({ id: "gh-62", title: "Status mirror", ac_ids: ["status-comments", "tests"] }));

  let r = uw("github", "status", "--repo", repo);
  check("baseline pass posts nothing", r.status === 0 && comments().length === 0, `exit=${r.status} baselined=${json(r)?.baselined}`);

  withStore(s => s.setTaskStatus("gh-62", "blocked", "validator-agent"));
  r = uw("github", "status", "--repo", repo, "--dry-run");
  check("negative: --dry-run publishes nothing", r.status === 0 && comments().length === 0 && json(r)?.previews?.length === 1,
    `previews=${json(r)?.previews?.length} comments=${comments().length}`);

  r = uw("github", "status", "--repo", repo);
  const first = comments();
  check("positive: agent status change posts one comment", r.status === 0 && first.length === 1 &&
    first[0].endpoint === `repos/${repo}/issues/62/comments` && first[0].body.includes("open → blocked") &&
    first[0].body.includes("<!-- underwright:report "), `comments=${first.length} ${first[0]?.body.split("\n")[1] ?? ""}`);

  r = uw("github", "status", "--repo", repo);
  check("positive: re-run is idempotent", r.status === 0 && comments().length === 1, `comments=${comments().length}`);

  withStore(s => s.setTaskStatus("gh-62", "open", "github-webhook"));
  r = uw("github", "status", "--repo", repo);
  check("negative: github-webhook change is not echoed", r.status === 0 && comments().length === 1, `comments=${comments().length}`);

  r = uw("github", "digest", "--repo", repo, "--force");
  const last = comments().at(-1);
  check("positive: forced digest posts AC summary", r.status === 0 && comments().length === 2 &&
    last.body.includes("Board digest") && last.body.includes("missing evidence for status-comments, tests"),
    `comments=${comments().length}`);

  r = uw("github", "status", "--repo", "evil/repo;rm -rf /");
  check("negative: invalid --repo rejected", r.status !== 0 && /owner\/name/.test(r.stderr) && comments().length === 2,
    `exit=${r.status}`);
} catch (error) {
  check("validator ran without crashing", false, String(error?.stack ?? error));
} finally {
  rmSync(dir, { recursive: true, force: true });
}

const failed = results.filter(ok => !ok).length;
console.log(failed ? `FAIL ${failed}/${results.length} checks failed` : `PASS all ${results.length} checks`);
process.exit(failed ? 1 : 0);
