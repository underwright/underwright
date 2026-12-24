#!/usr/bin/env node
/** gh-618 validator — scripts/promote-deploy.sh (main -> deploy/* promotion).
 *
 *  Builds throwaway fixture repos (bare remote + a "deploy checkout") whose
 *  deploy branch carries a pgClient() pstore.ts like the real one, then runs
 *  the promotion script against them with --skip-build --skip-test.
 *
 *  Positive: a clean main commit dry-runs OK with no ref moved; a commit
 *            already ported under the same (#PR) is skipped; .deploy-skip is
 *            honoured; --apply fast-forwards the deploy branch with a -x trailer.
 *  Negative: a conflicting main commit exits 2, names the file with the
 *            pgClient hotspot note, moves no ref, and leaves no worktree; a
 *            commit adding a raw postgres( pool exits 3 (bridge guard); a
 *            commit adding conflict-marker residue exits 3; --apply on a dirty
 *            deploy checkout is refused; a test failure new to the promoted
 *            tree exits 4 while a pre-existing deploy failure does not.
 *  Optional --live DIR: read-only dry-run against a real deploy checkout
 *            (prints its outcome; exit 0 or 2 both count as "ran non-interactively").
 *
 *  Requirements: git, bash. No build needed; fixtures live in a temp dir and
 *  are removed on exit. Exits non-zero on any failure. */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const script = join(root, "scripts", "promote-deploy.sh");
let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

const tmp = mkdtempSync(join(tmpdir(), "uw-618-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
const env = { ...process.env, GIT_AUTHOR_NAME: "v", GIT_AUTHOR_EMAIL: "v@x", GIT_COMMITTER_NAME: "v", GIT_COMMITTER_EMAIL: "v@x", GIT_CONFIG_NOSYSTEM: "1", HOME: tmp };
const git = (cwd, ...a) => execFileSync("git", a, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const write = (dir, f, s) => { mkdirSync(dirname(join(dir, f)), { recursive: true }); writeFileSync(join(dir, f), s); };
const commit = (dir, msg) => { git(dir, "add", "-A"); git(dir, "commit", "-q", "-m", msg); return git(dir, "rev-parse", "HEAD"); };
const run = (repo, ...a) => {
  const r = spawnSync("bash", [script, "--repo", repo, "--skip-build", "--skip-test", ...a], { env, encoding: "utf8" });
  return { code: r.status, out: (r.stdout ?? "") + (r.stderr ?? "") };
};

const MAIN_PSTORE = `import postgres from "postgres";\nexport async function connect(url) {\n  const sql = postgres(url, {\n    max: 16,\n  });\n  return sql;\n}\n`;
const DEPLOY_PSTORE = `import postgres from "postgres";\nexport function pgClient(url, opts = {}) {\n  return postgres(url, { ...opts });\n}\nexport async function connect(url) {\n  const sql = pgClient(url, {\n    max: 16,\n  });\n  return sql;\n}\n`;

/** Fresh fixture: bare origin, main + deploy/2099-01-01 diverged on pstore.ts. */
let n = 0;
function fixture() {
  const d = join(tmp, `f${n++}`);
  const origin = join(d, "origin.git"), work = join(d, "work"), deploy = join(d, "deploy");
  mkdirSync(d, { recursive: true });
  git(d, "init", "-q", "--bare", "-b", "main", origin);
  git(d, "clone", "-q", origin, work);
  git(work, "checkout", "-q", "-b", "main");
  write(work, "src/pstore.ts", MAIN_PSTORE); write(work, "README.md", "# fixture\n");
  commit(work, "base");
  git(work, "push", "-q", "origin", "main");
  git(work, "checkout", "-q", "-b", "deploy/2099-01-01");
  write(work, "src/pstore.ts", DEPLOY_PSTORE);
  commit(work, "deploy: route pools through pgClient (Lakebase bridge)");
  write(work, "src/ported.ts", "export const ported = 2;\n");
  commit(work, "gh-900: hand port onto deploy (#901)");
  git(work, "push", "-q", "origin", "deploy/2099-01-01");
  git(work, "checkout", "-q", "main");
  git(d, "clone", "-q", "-b", "deploy/2099-01-01", origin, deploy);
  return { work, deploy, origin };
}
const onMain = (fx, files, msg) => {
  git(fx.work, "checkout", "-q", "main");
  for (const [f, s] of Object.entries(files)) write(fx.work, f, s);
  const sha = commit(fx.work, msg);
  git(fx.work, "push", "-q", "origin", "main");
  return sha;
};
const deployHead = (fx) => git(fx.deploy, "rev-parse", "deploy/2099-01-01");
const worktrees = (fx) => git(fx.deploy, "worktree", "list").split("\n").length;

// ---- positive: clean pick dry-runs, ported commit skipped, nothing moves ----
{
  const fx = fixture();
  onMain(fx, { "src/ported.ts": "export const ported = 1;\n" }, "gh-900: the original fix (#901)");
  const clean = onMain(fx, { "src/new-feature.ts": "export const f = 1;\n" }, "gh-902: new feature (#903)");
  const before = deployHead(fx);
  const r = run(fx.deploy);
  check("clean main commit dry-runs OK (exit 0)", r.code === 0 && /DRY-RUN OK/.test(r.out), `exit=${r.code}`);
  check("dry-run picks the clean commit", r.out.includes(`picked`) && r.out.includes("gh-902"));
  check("commit ported under the same (#PR) is skipped", /skip \w+ gh-900: the original fix \(#901\) — already ported \(pr \(#901\)\)/.test(r.out));
  check("dry-run moves no deploy ref", deployHead(fx) === before);
  check("dry-run leaves no temp worktree", worktrees(fx) === 1);

  // ---- positive: --apply fast-forwards with a -x trailer ----
  const a = run(fx.deploy, "--apply");
  const msg = git(fx.deploy, "log", "-1", "--format=%B");
  check("--apply fast-forwards deploy (exit 0)", a.code === 0 && /APPLIED/.test(a.out) && deployHead(fx) !== before, `exit=${a.code}`);
  check("applied pick carries the cherry-pick -x trailer", msg.includes(`cherry picked from commit ${clean}`));
  check("deploy keeps pgClient after apply", git(fx.deploy, "show", "HEAD:src/pstore.ts").includes("export function pgClient"));
  const again = run(fx.deploy);
  check("rerun after apply finds nothing to promote", again.code === 0 && /nothing to promote/.test(again.out), `exit=${again.code}`);
}

// ---- positive: .deploy-skip on the deploy branch is honoured ----
{
  const fx = fixture();
  const sha = onMain(fx, { "src/pstore.ts": MAIN_PSTORE.replace("max: 16", "max: 32") }, "gh-904: main-only pool tweak (#905)");
  write(fx.deploy, ".deploy-skip", `# deliberate non-promotions\n${sha.slice(0, 9)}  gh-904 main-only\n`);
  commit(fx.deploy, "deploy: skip gh-904");
  const r = run(fx.deploy);
  check(".deploy-skip entry is skipped (exit 0, nothing to promote)", r.code === 0 && /skip list/.test(r.out) && /nothing to promote/.test(r.out), `exit=${r.code}`);
}

// ---- negative: conflicting pick is refused cleanly ----
{
  const fx = fixture();
  onMain(fx, { "src/pstore.ts": MAIN_PSTORE.replace("max: 16,", "max: 32,\n    idle_timeout: 20,") }, "gh-906: pool tuning (#907)");
  const before = deployHead(fx);
  const r = run(fx.deploy);
  check("conflicting pick exits 2", r.code === 2, `exit=${r.code}`);
  check("conflict names src/pstore.ts with the pgClient hotspot note", /conflict: src\/pstore\.ts — pgClient\(\) vs postgres\(url\)/.test(r.out));
  check("conflict moves no deploy ref", deployHead(fx) === before);
  check("conflict leaves no temp worktree / residue", worktrees(fx) === 1 && git(fx.deploy, "status", "--porcelain") === "");
}

// ---- negative: a new raw postgres( pool is refused (bridge guard) ----
{
  const fx = fixture();
  onMain(fx, { "src/pstore.ts": MAIN_PSTORE + `export const election = () => postgres(process.env.URL, { max: 1 });\n` }, "gh-908: election pool (#909)");
  const before = deployHead(fx);
  const r = run(fx.deploy);
  check("raw postgres( pool on deploy is refused (exit 3)", r.code === 3 && /GUARD FAIL: src\/pstore\.ts raw postgres\(/.test(r.out), `exit=${r.code}`);
  check("guard failure moves no deploy ref", deployHead(fx) === before);
}

// ---- negative: conflict-marker residue is refused ----
{
  const fx = fixture();
  onMain(fx, { "src/residue.ts": "export const a = 1;\n<<<<<<< HEAD\nexport const b = 1;\n=======\nexport const b = 2;\n>>>>>>> abc123\n" }, "gh-910: shipped residue (#911)");
  const r = run(fx.deploy);
  check("conflict-marker residue is refused (exit 3)", r.code === 3 && /GUARD FAIL: conflict-marker residue/.test(r.out), `exit=${r.code}`);
}

// ---- negative: --apply refuses a dirty deploy checkout ----
{
  const fx = fixture();
  onMain(fx, { "src/new.ts": "export const x = 1;\n" }, "gh-912: clean (#913)");
  write(fx.deploy, "README.md", "# dirty\n");
  const before = deployHead(fx);
  const r = run(fx.deploy, "--apply");
  check("--apply refuses a dirty deploy checkout", r.code !== 0 && /clean tracked tree/.test(r.out) && deployHead(fx) === before, `exit=${r.code}`);
}

// ---- test gate: pre-existing red on deploy passes, new red blocks ----
// The fixture "suite" prints a vitest-style FAIL line per name in fails.txt.
{
  const fx = fixture();
  const suite = `import { readFileSync, readdirSync } from "node:fs";\nconst f = readdirSync(".").filter(n => /^fails.*\\.txt$/.test(n)).flatMap(n => readFileSync(n, "utf8").split("\\n").filter(Boolean));\nfor (const n of f) console.log(" FAIL  " + n);\nprocess.exit(f.length ? 1 : 0);\n`;
  write(fx.deploy, "package.json", JSON.stringify({ name: "fx", type: "module", scripts: { test: "node t.mjs" } }));
  write(fx.deploy, "t.mjs", suite);
  write(fx.deploy, "fails.txt", "test/packaging.test.ts > known red on deploy\n");
  commit(fx.deploy, "deploy: fixture suite with a known-red test");
  mkdirSync(join(fx.deploy, "node_modules"));
  writeFileSync(join(fx.deploy, ".git", "info", "exclude"), "node_modules\n");
  onMain(fx, { "src/ok.ts": "export const ok = 1;\n" }, "gh-914: harmless (#915)");
  const ok = spawnSync("bash", [script, "--repo", fx.deploy, "--skip-build"], { env, encoding: "utf8" });
  const okOut = ok.stdout + ok.stderr;
  check("pre-existing deploy test failure does not block (exit 0)", ok.status === 0 && /pre-existing FAIL: test\/packaging/.test(okOut), `exit=${ok.status}`);
  onMain(fx, { "fails-new.txt": "test/new.test.ts > broken by promotion\n" }, "gh-916: breaks a test (#917)");
  const bad = spawnSync("bash", [script, "--repo", fx.deploy, "--skip-build"], { env, encoding: "utf8" });
  const badOut = bad.stdout + bad.stderr;
  check("test failure new to the promoted tree blocks (exit 4)", bad.status === 4 && /new FAIL: test\/new\.test\.ts/.test(badOut) && !/new FAIL: test\/packaging/.test(badOut), `exit=${bad.status}`);
  check("test-gate runs leave no worktrees", worktrees(fx) === 1);
}

// ---- optional: read-only dry-run against a real deploy checkout ----
const live = process.argv.indexOf("--live");
if (live > 0) {
  const dir = process.argv[live + 1];
  if (!dir || !existsSync(dir)) check("--live checkout exists", false, String(dir));
  else {
    const before = git(dir, "rev-parse", "HEAD");
    const r = spawnSync("bash", [script, "--repo", dir, "--skip-build", "--skip-test"], { encoding: "utf8" });
    console.log((r.stdout + r.stderr).trim().split("\n").map(l => `  | ${l}`).join("\n"));
    check("live dry-run ran non-interactively (exit 0 or 2)", r.status === 0 || r.status === 2, `exit=${r.status}`);
    check("live dry-run moved no ref", git(dir, "rev-parse", "HEAD") === before);
  }
}

console.log(failures ? `\n${failures} check(s) FAILED` : "\nall checks PASS");
process.exit(failures ? 1 : 0);
