#!/usr/bin/env node
// gh-407: repo-owned form of the watch timer's GitHub mirror section.
// Runs the two mirror commands and validates that both emit parseable JSON.
// Usage: node scripts/uw-watch-github-mirror.mjs --repo owner/name
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const cli = process.env.UNDERWRIGHT_CLI ?? join(root, "dist", "cli.js");
const repoIdx = process.argv.indexOf("--repo");
const repo = repoIdx === -1 ? process.env.UNDERWRIGHT_GITHUB_REPO : process.argv[repoIdx + 1];
if (!repo) {
  console.error("usage: node scripts/uw-watch-github-mirror.mjs --repo owner/name");
  process.exit(1);
}

function runMirror(args) {
  const r = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", env: process.env });
  let json = null;
  try { json = JSON.parse(r.stdout ?? ""); } catch { /* reported below */ }
  return {
    args,
    exit: r.status ?? 1,
    json,
    stderr: (r.stderr ?? "").trim().slice(0, 500),
    parse_error: json === null,
  };
}

const status = runMirror(["github", "status", "--repo", repo]);
const digest = runMirror(["github", "digest", "--repo", repo, "--due"]);
const failures = [];
for (const result of [status, digest]) {
  if (result.exit !== 0) failures.push(`${result.args[1]} exited ${result.exit}`);
  if (result.parse_error) failures.push(`${result.args[1]} emitted non-JSON stdout`);
}
const out = { ok: failures.length === 0, repo, status: status.json, digest: digest.json, failures };
console.log(JSON.stringify(out, null, 2));
process.exit(failures.length ? 1 : 0);
