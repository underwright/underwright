#!/usr/bin/env node
// Post-deploy validator for gh-602 (repo-named board title) and gh-603
// (status=blocked filter must not leak resolved escalations).
// Hermetic: drives dist/dashboard.js directly, no server or DB needed.
// Usage: node scripts/validate-gh-602-603.mjs   (run `npm run build` first)
import { renderDashboard, filterSortTasks, parseTaskQuery } from "../dist/dashboard.js";

let pass = 0, fail = 0;
const check = (name, cond) => { console.log(`${cond ? "PASS" : "FAIL"} ${name}`); cond ? pass++ : fail++; };

const tasks = [
  { id: "t-open", title: "Plain open", status: "open", priority: 1, blocked_artifacts: 0 },
  { id: "t-esc", title: "Actively escalating", status: "open", priority: 1, blocked_artifacts: 1 },
  { id: "t-blocked", title: "Status blocked", status: "blocked", priority: 2, blocked_artifacts: 0 },
  { id: "t-done-stale", title: "Done with stale escalation", status: "done", priority: 1, blocked_artifacts: 3 },
  { id: "t-review-stale", title: "In review with stale escalation", status: "in_review", priority: 1, blocked_artifacts: 1 },
];
const q = (over = {}) => ({ status: "all", q: "", sort: "priority", ...over });
const ids = (list) => list.map((t) => t.id).sort();

// gh-603 — the filter
check("blocked filter keeps status=blocked tasks", ids(filterSortTasks(tasks, q({ status: "blocked" }))).includes("t-blocked"));
check("blocked filter keeps actively-escalating open tasks", ids(filterSortTasks(tasks, q({ status: "blocked" }))).includes("t-esc"));
check("blocked filter drops done tasks with stale escalations", !ids(filterSortTasks(tasks, q({ status: "blocked" }))).includes("t-done-stale"));
check("blocked filter drops in_review tasks with stale escalations", !ids(filterSortTasks(tasks, q({ status: "blocked" }))).includes("t-review-stale"));
check("blocked filter drops plain open tasks", !ids(filterSortTasks(tasks, q({ status: "blocked" }))).includes("t-open"));

// gh-603 — the rendered blocked view + Escalations section
const blockedHtml = renderDashboard({ tasks }, { tasks: { query: q({ status: "blocked" }) } });
check("blocked view omits done task with stale escalation", !blockedHtml.includes("Done with stale escalation"));
check("blocked view shows actively-escalating open task", blockedHtml.includes("Actively escalating"));

// gh-602 — repo-named title
const titled = renderDashboard({ tasks }, { repos: ["underwright/underwright", "alandennis1024/kraftina"] });
check("title names primary + secondary repos", titled.includes("<title>Underwright board — underwright/underwright · alandennis1024/kraftina</title>"));
check("h1 names the repos", titled.includes("<h1>Underwright board — underwright/underwright · alandennis1024/kraftina</h1>"));
const plain = renderDashboard({ tasks });
check("no repos configured → unchanged title", plain.includes("<title>Underwright board</title>") && !plain.includes(" — "));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
