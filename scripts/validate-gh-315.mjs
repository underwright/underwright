#!/usr/bin/env node
// gh-315 post-deploy validation: sprint-end closeout deck + RAG status.
// Run from a checkout with `npm run build` done:
//
//   node scripts/validate-gh-315.mjs
//       scratch mode — builds a fixture sprint in a throwaway SQLite store
//       using the deployed build's code (no shared-state side effects)
//   UNDERWRIGHT_DB=/path/underwright.db node scripts/validate-gh-315.mjs --sprint SP_ID
//   DATABASE_URL=postgres://...         node scripts/validate-gh-315.mjs --sprint SP_ID
//       additionally checks a sprint already closed on the deployed store,
//       READ-ONLY (immutability is checked via the catalog, not by writing)
//
// Each case prints PASS/FAIL/SKIP; exit code is non-zero on any FAIL.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore } from "../dist/store.js";
import { renderSprintDeck, resolvePath, formatValue } from "../dist/sprint-deck.js";

const arg = name => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
const sprintArg = arg("--sprint");
let failed = 0;
const report = (ok, name, detail = "") => {
  const tag = ok === null ? "SKIP" : ok ? "PASS" : "FAIL";
  if (ok === false) failed++;
  console.log(`${tag} ${name}${detail ? ` — ${detail}` : ""}`);
};
const sha = s => createHash("sha256").update(s).digest("hex");
const unescape = s => s.replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

/** Returns { traced, mismatches, untracedDigits } for a deck vs its snapshot. */
function trace(html, closeout) {
  const re = /<(span|text)[^>]*data-src="([^"]+)" data-fmt="([^"]+)">([^<]*)<\/\1>/g;
  let traced = 0; const mismatches = [];
  for (const m of html.matchAll(re)) {
    traced++;
    const want = formatValue(resolvePath(closeout, unescape(m[2])), m[3]);
    if (unescape(m[4]) !== want) mismatches.push(`${m[2]}: shown ${m[4]} ≠ ${want}`);
  }
  const body = html.slice(html.indexOf("<body>")).replace(/<script>[\s\S]*?<\/script>/g, "").replace(re, "").replace(/<[^>]+>/g, " ");
  return { traced, mismatches, untracedDigits: (body.match(/\S*\d\S*/g) ?? []).slice(0, 5) };
}

function checkDeckPair(label, deck, closeoutRow) {
  const closeout = JSON.parse(closeoutRow.content);
  report(deck.content === renderSprintDeck(closeout), `${label}: positive: stored deck is exactly the rendering of its stored closeout snapshot`);
  report(sha(deck.content) === deck.sha256 && sha(closeoutRow.content) === closeoutRow.sha256, `${label}: positive: sha256 matches content`);
  const t = trace(deck.content, closeout);
  report(t.traced > 20 && t.mismatches.length === 0, `${label}: positive: every data-src figure equals its engine value`,
    `${t.traced} figures${t.mismatches.length ? `; ${t.mismatches.slice(0, 3).join("; ")}` : ""}`);
  report(t.untracedDigits.length === 0, `${label}: negative: no hand-aggregated numbers in slide text`, t.untracedDigits.join(" "));
  report(["green", "yellow", "red"].includes(closeout.rag?.status) && deck.content.includes(`data-rag="${closeout.rag.status}"`),
    `${label}: positive: RAG badge rendered`, closeout.rag?.status);
  return closeout;
}

// --- scratch mode ----------------------------------------------------------
const dir = mkdtempSync(join(tmpdir(), "uw-validate-315-"));
const oldPolicy = process.env.UNDERWRIGHT_POLICY;
try {
  writeFileSync(join(dir, "policy.json"), JSON.stringify({ dod: {}, enforcement: "observe",
    sprint_deck: { rag: { green_min_closed_ratio: 0.9, yellow_min_closed_ratio: 0.5 } } }));
  process.env.UNDERWRIGHT_POLICY = join(dir, "policy.json");
  const store = await openStore(join(dir, "scratch.db"));
  try {
    const S = "2026-11-02T00:00:00.000Z", E = "2026-11-12T00:00:00.000Z";
    await store.createSprint({ id: "sp-val", name: "Validation sprint", goal: "Prove the deck", starts_at: S, ends_at: E, created_by: "validator" });
    await store.activateSprint("sp-val", "validator");
    const db = store.db;
    for (const id of ["v1", "v2", "v3", "v4"]) {
      await store.createTask({ id, title: id, estimate: "S", created_by: "validator" });
      await store.sprintAddTask("sp-val", id, "validator", S);
      db.prepare("INSERT INTO events (entity_type, entity_id, action, actor, data, created_at) VALUES ('task',?,?,?,?,?)")
        .run(id, "created", "validator", "{}", "2026-11-02T01:00:00.000Z");
    }
    for (const id of ["v1", "v2", "v3"]) {  // 3/4 = 75% → yellow under green 0.9 / yellow 0.5
      db.prepare("INSERT INTO evidence (id, task_id, agent_id, kind, command, exit_code, output, ac_ids, created_at) VALUES (?,?,?,?,?,?,?,'[]',?)")
        .run(`ev-${id}`, id, "validator", "test_run", "", 0, "", "2026-11-03T09:00:00.000Z");
      db.prepare("INSERT INTO events (entity_type, entity_id, action, actor, data, created_at) VALUES ('task',?,?,?,?,?)")
        .run(id, "completed", "validator", "{}", "2026-11-03T10:00:00.000Z");
    }

    const bad = await store.closeSprint("sp-val", "validator", { goal_verdict: "awesome" });
    report(Boolean(bad.error) && (await store.getSprint("sp-val")).status === "active",
      "scratch: negative: invalid goal_verdict is rejected and the sprint stays open", bad.error);

    const closed = await store.closeSprint("sp-val", "validator", { goal_verdict: "met", verdict_note: "validator run" });
    report(closed.status === "closed" && closed.closeout?.version === 1, "scratch: positive: close_sprint writes closeout+deck v1", JSON.stringify(closed.closeout));
    report(closed.closeout?.rag === "yellow", "scratch: positive: RAG follows policy thresholds (75% → yellow)", closed.closeout?.rag);
    checkDeckPair("scratch", await store.getSprintArtifact("sp-val", "deck"), await store.getSprintArtifact("sp-val", "closeout"));

    const v1 = await store.getSprintArtifact("sp-val", "deck", 1);
    let blocked = false;
    try { db.prepare("UPDATE sprint_artifacts SET content='x' WHERE sprint_id='sp-val'").run(); } catch (e) { blocked = /immutable/.test(String(e)); }
    report(blocked, "scratch: negative: UPDATE of a stored artifact is rejected");
    blocked = false;
    try { db.prepare("DELETE FROM sprint_artifacts WHERE sprint_id='sp-val'").run(); } catch (e) { blocked = /immutable/.test(String(e)); }
    report(blocked, "scratch: negative: DELETE of a stored artifact is rejected");

    const v2 = await store.regenerateSprintCloseout("sp-val", "validator", { goal_verdict: "missed" });
    report(v2.version === 2 && v2.rag === "red", "scratch: positive: correction is a new version (missed verdict → red)", JSON.stringify(v2));
    report((await store.getSprintArtifact("sp-val", "deck", 1)).sha256 === v1.sha256, "scratch: negative: v1 is unchanged after the correction");

    await store.closeSprint("sp-val", "validator");
    report((await store.listSprintArtifacts("sp-val")).length === 4, "scratch: negative: re-closing a closed sprint writes no new version");
  } finally {
    await store.close();
  }
} catch (e) {
  report(false, "scratch: run", String(e?.stack ?? e));
} finally {
  if (oldPolicy === undefined) delete process.env.UNDERWRIGHT_POLICY; else process.env.UNDERWRIGHT_POLICY = oldPolicy;
  rmSync(dir, { recursive: true, force: true });
}

// --- deployed store (read-only) ------------------------------------------
if (!sprintArg) {
  report(null, "deployed: closed sprint artifacts", "pass --sprint SP_ID to check a sprint closed on the deployed store");
} else {
  const store = await openStore(process.env.UNDERWRIGHT_DB ?? "underwright.db");
  try {
    const list = await store.listSprintArtifacts(sprintArg);
    const versions = [...new Set(list.map(a => a.version))];
    report(versions.length > 0 && versions.every(v => list.filter(a => a.version === v).length === 2),
      "deployed: positive: sprint has closeout+deck pairs", list.map(a => `${a.kind}@${a.version}`).join(", ") || "none");
    for (const v of versions) {
      const deck = await store.getSprintArtifact(sprintArg, "deck", v);
      const co = await store.getSprintArtifact(sprintArg, "closeout", v);
      if (deck && co) checkDeckPair(`deployed v${v}`, deck, co);
    }
    const trig = process.env.DATABASE_URL
      ? await store.nodeQuery("SELECT tgname AS name FROM pg_trigger WHERE tgname = ?", ["sprint_artifacts_immutable"])
      : await store.nodeQuery("SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE ?", ["sprint_artifacts_no_%"]);
    report(trig.length >= 1, "deployed: negative: immutability trigger(s) installed (writes would be rejected)", trig.map(t => t.name).join(", "));
  } finally {
    await store.close();
  }
}

console.log(failed ? `\n${failed} FAILED` : "\nALL PASS");
process.exit(failed ? 1 : 0);
