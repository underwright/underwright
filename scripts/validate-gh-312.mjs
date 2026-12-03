#!/usr/bin/env node
// gh-312 post-deploy validation: dashboard sprint view (/sprint) is a pure
// projection of sprint_rollup. Run from a checkout with `npm run build` done:
//
//   node scripts/validate-gh-312.mjs --url https://<dashboard-host> [--token T] [--sprint ID]
//
// --url     deployed dashboard base URL (omit to run only the offline cases)
// --token   dashboard bearer token (UNDERWRIGHT_TOKEN env also honoured)
// --sprint  sprint id to inspect (default: whatever /sprint picks)
//
// Each case prints PASS/FAIL/SKIP; exit code is non-zero on any FAIL.
import { computeSprintRollup } from "../dist/sprint-rollup.js";
import { renderSprintPage } from "../dist/dashboard.js";

const arg = name => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
const base = arg("--url")?.replace(/\/$/, "");
const token = arg("--token") ?? process.env.UNDERWRIGHT_TOKEN;
let sprintId = arg("--sprint");
let failed = 0;
const report = (ok, name, detail = "") => {
  const tag = ok === null ? "SKIP" : ok ? "PASS" : "FAIL";
  if (ok === false) failed++;
  console.log(`${tag} ${name}${detail ? ` — ${detail}` : ""}`);
};
const getPath = (obj, path) => path.split(/\.|\[|\]/).filter(Boolean).reduce((o, k) => o?.[k], obj);
const traceable = (html, rollup) => {
  const tagged = [...html.matchAll(/data-src="([^"]+)">([^<]*)</g)];
  const bad = tagged.filter(([, p, shown]) => shown !== String(getPath(rollup, p) ?? "—"));
  return { n: tagged.length, bad: bad.map(([, p, s]) => `${p}=${s}`) };
};

// --- offline (code-level) cases: catch a stale build being deployed --------
const day = d => `2026-11-0${d}T00:00:00.000Z`;
const fixture = computeSprintRollup({
  sprint: { id: "sp-fx", name: "fixture", status: "active", starts_at: day(2), ends_at: day(6) },
  membership: [
    { task_id: "A", added_at: day(2) }, { task_id: "B", added_at: day(2), removed_at: "2026-11-03T12:00:00.000Z" },
    { task_id: "C", added_at: "2026-11-03T06:00:00.000Z" },
  ],
  tasks: [{ id: "A", title: "a", status: "done", ac_ids: '["x"]' }, { id: "B", title: "b", status: "open" }, { id: "C", title: "c", status: "blocked" }],
  events: [
    { entity_id: "A", action: "created", actor: "f", created_at: "2026-11-01T00:00:00.000Z" },
    { entity_id: "A", action: "completed", actor: "f", created_at: "2026-11-04T10:00:00.000Z" },
    { entity_id: "B", action: "created", actor: "f", created_at: "2026-11-01T00:00:00.000Z" },
    { entity_id: "C", action: "created", actor: "f", created_at: "2026-11-03T05:00:00.000Z" },
    { entity_id: "C", action: "blocked", actor: "f", created_at: "2026-11-04T05:00:00.000Z" },
  ],
  evidence: [], claims: [], artifacts: [], as_of: "2026-11-05T12:00:00.000Z",
});
const remaining = fixture.burndown.map(p => p.remaining).join(",");
report(remaining === "2,2,1,1", "positive: fixture burndown remaining per day = 2,2,1,1 (add C, remove B, complete A)", remaining);
report(fixture.scope_creep.added_after_activation === 1 && fixture.summary.blocked === 1,
  "positive: scope creep (C added mid-sprint) and blocked item counted by the rollup");
const fxHtml = renderSprintPage(fixture, []);
const fx = traceable(fxHtml, fixture);
report(fx.n > 10 && fx.bad.length === 0, "positive: every tagged number in the rendered page equals its rollup field", `${fx.n} tagged, bad=${fx.bad.join(" ")}`);
report(/class="sprint-blocked" data-task="C"/.test(fxHtml) && !/class="sprint-stale" data-task="C"/.test(fxHtml),
  "positive: blocked row uses the blocked treatment (not the stale one)");
const tampered = traceable(fxHtml.replace('data-src="summary.scope">2<', 'data-src="summary.scope">99<'), fixture);
report(tampered.bad.length === 1, "negative: a number not matching the rollup is detected by the traceability check");

// --- deployed cases ---------------------------------------------------------
if (!base) {
  report(null, "deployed: /sprint renders", "no --url given");
} else {
  const withTok = p => `${base}${p}${token ? `${p.includes("?") ? "&" : "?"}token=${encodeURIComponent(token)}` : ""}`;
  const res = await fetch(withTok(sprintId ? `/sprint/${encodeURIComponent(sprintId)}` : "/sprint"), { redirect: "manual" });
  const html = await res.text();
  report(res.status === 200 && /<title>Sprint/.test(html), "positive: GET /sprint returns the sprint view (or graceful empty state)", `HTTP ${res.status}`);
  if (!sprintId) sprintId = html.match(/<h1>[^<]*<span class="badge">[^<]*<\/span><\/h1>\s*<p class="meta"><code>([^<]+)<\/code>/)?.[1];
  if (!sprintId) {
    report(null, "deployed: traceability against /sprint/<id>.json", "no sprint exists yet (empty state shown)");
  } else {
    const asOf = new Date().toISOString();
    const [page, json] = await Promise.all([
      fetch(withTok(`/sprint/${encodeURIComponent(sprintId)}?as_of=${asOf}`)).then(r => r.text()),
      fetch(withTok(`/sprint/${encodeURIComponent(sprintId)}.json?as_of=${asOf}`)).then(r => r.json()),
    ]);
    const t = traceable(page, json);
    report(t.n > 10 && t.bad.length === 0, `positive: ${sprintId} page numbers all equal sprint_rollup JSON`, `${t.n} tagged, bad=${t.bad.join(" ")}`);
    report(Array.isArray(json.burndown) && /aria-label="Sprint burndown"|no burndown yet/.test(page), "positive: burndown section rendered from rollup.burndown", `${json.burndown?.length} points`);
  }
  const missing = await fetch(withTok("/sprint/does-not-exist-gh-312"));
  report(missing.status === 404, "negative: unknown sprint id → 404", `HTTP ${missing.status}`);
  if (token) {
    const anon = await fetch(`${base}/sprint`, { redirect: "manual" });
    report(anon.status === 401, "negative: /sprint without a token is rejected", `HTTP ${anon.status}`);
  } else report(null, "negative: /sprint without a token is rejected", "no token configured");
  const post = await fetch(withTok("/sprint"), { method: "POST" });
  report(post.status === 404, "negative: /sprint is read-only (POST → 404)", `HTTP ${post.status}`);
}

console.log(failed ? `\n${failed} FAILED` : "\nALL PASS");
process.exit(failed ? 1 : 0);
