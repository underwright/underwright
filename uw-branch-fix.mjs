import { execFileSync } from "node:child_process";
import fs from "node:fs";

const repo = "/home/alan/code/underwright";
const git = (args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
const wtMap = new Map();
for (const block of git(["worktree", "list", "--porcelain"]).split("\n\n")) {
  const path = block.match(/^worktree (.+)$/m)?.[1];
  const branch = block.match(/^branch refs\/heads\/(.+)$/m)?.[1];
  if (path && branch) {
    if (!wtMap.has(branch)) wtMap.set(branch, []);
    wtMap.get(branch).push(path);
  }
}
const statusLines = (path) =>
  execFileSync("git", ["-C", path, "status", "--porcelain"], { encoding: "utf8" }).split("\n").filter((l) => l.length > 0);
const debrisOnly = (path) => statusLines(path).every((l) => /^( M \.mcp\.json|\?\? \.(claude|cursor)\/)/.test(l));

const ids = fs.readFileSync("/tmp/uw-ids-uw.txt", "utf8").trim().split("\n");
const mode = process.argv[2] || "plan";
let reset = 0, fixed = 0;
const kept = [];
for (const id of ids) {
  const b = `uw/${id}`;
  try { git(["show-ref", "--verify", "-q", `refs/heads/${b}`]); } catch { continue; }
  if (!git(["ls-tree", b, "--", ".mcp.json"])) continue; // already untracked
  const ahead = Number(git(["rev-list", "--count", b, "--not", "origin/main"]));
  const paths = wtMap.get(b) ?? [];
  if (ahead === 0) {
    const unsafe = paths.filter((p) => !debrisOnly(p));
    if (unsafe.length) { kept.push(`${id}: worktree(s) have non-debris changes: ${unsafe.join(", ")}`); continue; }
    if (mode === "apply") {
      for (const p of paths) git(["worktree", "remove", "--force", p]);
      git(["branch", "-D", b]);
    }
    reset++;
  } else {
    if (mode === "apply") {
      if (!paths.length) { kept.push(`${id}: ahead=${ahead} with no worktree — left alone`); continue; }
      const wt = paths[0];
      try {
        git(["-C", wt, "rm", "--cached", "-q", ".mcp.json"]);
        git(["-C", wt, "commit", "-q", "-m", "chore: untrack .mcp.json (dispatch guard)", "--", ".mcp.json"]);
        fixed++;
      } catch (e) { kept.push(`${id}: commit failed ${String(e.message).slice(0, 100)}`); }
    } else fixed++;
  }
}
console.log(mode === "plan" ? "would reset/fix:" : "reset/fix:", reset, fixed);
for (const k of kept) console.log("kept:", k);
