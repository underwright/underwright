#!/usr/bin/env node
// gh-526 validation: Partyline queue → board bridge, against a recorded
// partyline fixture (test/fixtures/partyline-bridge.json — queue list JSON +
// the referenced gh issues). Temp policy + temp SqliteStore; drives the real
// feed + write-back path with a fake partyline runner that records argv.
//   positive: the selection feeds exactly once with DoR fields; its open
//     `Blocked by` prerequisite feeds first with a modeled dep edge; both are
//     claimed under the fleet identity; lifecycle events are written back.
//   negative: an already-on-board spec_ref is skipped (no duplicate, no
//     claim); the dep-blocked item cannot be claimed ahead of its
//     prerequisite; a human-claimed item is left alone; repeat runs feed 0.
// Requirements: `npm run build` first. Prints PASS/FAIL, exits non-zero on fail.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const fixture = JSON.parse(readFileSync(new URL("../test/fixtures/partyline-bridge.json", import.meta.url), "utf8"));
const repo = fixture.repo;
const dir = mkdtempSync(join(tmpdir(), "uw-validate-526-"));
const policyPath = join(dir, "policy.json");
writeFileSync(policyPath, JSON.stringify({
  github_sync: { primary_repo: "underwright/underwright" },
  github_labels: { "*": { estimate: { "sp:3": "M" } } },
  partyline_bridge: { enabled: true, repos: [repo], identity: "uw-fleet", max_feed_per_tick: 3 },
}));
process.env.UNDERWRIGHT_POLICY = policyPath;

const { SqliteStore } = await import("../dist/store.js");
const { partylineBridgeTick } = await import("../dist/partyline-bridge.js");

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
const calls = [];
const deps = {
  partyline: (argv) => {
    calls.push(argv.join(" "));
    if (argv[0] === "queue") return JSON.stringify(fixture.queue);
    return "ok";
  },
  fetchIssue: (r, n) => {
    const i = r === repo ? fixture.issues[String(n)] : undefined;
    return i ? { ...i, url: `https://github.com/${r}/issues/${n}` } : null;
  },
};
const id = (n) => `gh-aura-${n}`;

const store = new SqliteStore(join(dir, "store.db"));
try {
  // Pre-existing board task for #7100 under a hand-fed id (spec_ref dedupe).
  await store.createTask({ id: "task-handfed", title: "hand-fed", spec_ref: `https://github.com/${repo}/issues/7100` });

  const t1 = await partylineBridgeTick(store, deps);
  const fedIds = t1.feed.fed.map((f) => f.id);
  check("feed: prerequisite then selection fed, nothing else", JSON.stringify(fedIds) === JSON.stringify([id(7067), id(7069)]), fedIds.join(","));

  const sel = await store.getTask(id(7069));
  const pre = await store.getTask(id(7067));
  check("feed: selection carries DoR fields (estimate/priority/ac_ids/type/cluster)",
    sel?.estimate === "L" && sel.priority === 1 && sel.ac_ids.length === 2 && sel.type === "bug" && sel.cluster === "native-build",
    `est=${sel?.estimate} prio=${sel?.priority} ac=${JSON.stringify(sel?.ac_ids)} type=${sel?.type} cluster=${sel?.cluster}`);
  check("deps: dep edge modeled (selection blocked_by prerequisite)",
    JSON.stringify(sel?.blocked_by) === JSON.stringify([id(7067)]) && pre?.ac_ids.length === 1 && pre?.estimate === "M",
    `blocked_by=${JSON.stringify(sel?.blocked_by)} pre.est=${pre?.estimate}`);
  const early = await store.claimTask(id(7069), "agent@validate");
  check("deps: dep-blocked selection cannot dispatch ahead of its prerequisite", !!early?.error, early?.error ?? "claimed!");
  const claimOrder = calls.filter((c) => c.startsWith("claim-issue")).map((c) => c.split(" ")[1]);
  check("identity: fed issues claimed in partyline under the fleet identity, prerequisite first",
    JSON.stringify(claimOrder) === JSON.stringify(["7067", "7069"]) && calls.every((c) => !c.startsWith("claim-issue") || c.endsWith("--agent uw-fleet")),
    claimOrder.join(","));
  check("identity: human-claimed queue item left alone",
    t1.feed.skipped.some((s) => s.ref === `${repo}#7200` && /claimed in partyline by alan_aura_6/.test(s.reason)) && !(await store.getTask(id(7200))));
  check("dedupe: already-on-board spec_ref skipped, no duplicate import",
    t1.feed.skipped.some((s) => s.ref === `${repo}#7100` && s.reason === "already on board as task-handfed") && !(await store.getTask(id(7100))));

  calls.length = 0;
  const t2 = await partylineBridgeTick(store, deps);
  check("dedupe: repeat run feeds nothing and claims nothing",
    t2.feed.fed.length === 0 && !calls.some((c) => c.startsWith("claim-issue")),
    t2.feed.skipped.map((s) => `${s.ref}: ${s.reason}`).join("; "));

  // Lifecycle: prerequisite claimed → done, selection unblocks → claimed → blocked.
  calls.length = 0;
  await store.claimTask(id(7067), "agent@validate");
  await store.setTaskStatus(id(7067), "done", "agent@validate");
  await store.claimTask(id(7069), "agent@validate");
  await store.setTaskStatus(id(7069), "blocked", "agent@validate");
  const t3 = await partylineBridgeTick(store, deps);
  const ev = t3.writeback.emitted.map((e) => `${e.id}:${e.event}`).sort();
  check("ledger: sprint events written back for fed tasks' transitions",
    JSON.stringify(ev) === JSON.stringify([`${id(7067)}:validation_passed`, `${id(7069)}:validation_failed`]) &&
    calls.includes("sprint record-event --issue 7067 --type validation_passed --result PASS") &&
    calls.includes("sprint record-event --issue 7069 --type validation_failed --result FAIL"), ev.join(","));
  const t4 = await partylineBridgeTick(store, deps);
  check("ledger: events are emitted at most once", t4.writeback.emitted.length === 0);
  const audit = (await store.auditLog(500)).filter((e) => e.action === "partyline_feed");
  check("audit: partyline_feed logged once per fed task", audit.length === 2, audit.map((e) => e.entity_id).join(","));
} finally {
  await store.close();
  rmSync(dir, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(`${failed.length ? "FAIL" : "PASS"} validate-partyline-bridge: ${results.length - failed.length}/${results.length} checks`);
process.exit(failed.length ? 1 : 0);
