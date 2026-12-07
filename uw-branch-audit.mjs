import { execFileSync } from "node:child_process";
import fs from "node:fs";

const repo = "/home/alan/code/underwright";
const git = (args, opts = {}) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", ...opts }).trim();

const ids = fs.readFileSync("/tmp/uw-ids-uw.txt", "utf8").trim().split("\n");
const wt = new Map();
for (const line of git(["worktree", "list", "--porcelain"]).split("\n\n")) {
  const path = line.match(/^worktree (.+)$/m)?.[1];
  const branch = line.match(/^branch refs\/heads\/(.+)$/m)?.[1];
  if (path && branch) wt.set(branch, path);
}
const out = [];
for (const id of ids) {
  const b = `uw/${id}`;
  try { git(["show-ref", "--verify", "-q", `refs/heads/${b}`]); } catch { out.push({ id, b, exists: false }); continue; }
  const tracked = git(["ls-tree", b, "--", ".mcp.json"]).length > 0;
  if (!tracked) { out.push({ id, b, exists: true, tracked: false }); continue; }
  const ahead = Number(git(["rev-list", "--count", b, "--not", "origin/main"]));
  const path = wt.get(b) || null;
  let dirty = null;
  if (path) {
    try { dirty = execFileSync("git", ["-C", path, "status", "--porcelain"], { encoding: "utf8" }).trim().split("\n").filter(Boolean).length; } catch { dirty = -1; }
  }
  out.push({ id, b, exists: true, tracked: true, ahead, wt: path, dirty });
}
fs.writeFileSync("/tmp/uw-branch-audit.json", JSON.stringify(out, null, 1));
const st = out.filter((o) => o.tracked);
console.log("existing:", out.filter((o) => o.exists).length, "stale:", st.length);
const buckets = {};
for (const o of st) { const k = `ahead=${o.ahead === 0 ? 0 : ">0"} wt=${o.wt ? (o.dirty === 0 ? "clean" : "dirty") : "none"}`; buckets[k] = (buckets[k] || 0) + 1; }
console.log(buckets);
for (const o of st) console.log(o.id, "ahead=" + o.ahead, "wt=" + (o.wt ? o.wt.replace("/home/alan/code/underwright/", "") : "-"), "dirty=" + o.dirty);
