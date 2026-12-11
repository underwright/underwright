#!/usr/bin/env node
// gh-560 post-deploy validation: seat projections keep full observation detail.
// Ingests a fixture batch through the real Store.ingestObservations path on a
// temp sqlite DB, then checks:
//   positive: an absolute-unit quota_usage obs (credits) lands in
//             seat_quota_windows with unit/used_value/limit_value/remaining,
//             parsed facts, the raw doc, observation_id — and percent_used is
//             a real percent (35.031/35 → ~100.09), not the raw credit count.
//   positive: a seat_state obs stores facts + doc + observation_id.
//   positive: a non-capacity signal (account_details) lands in
//             seat_signal_latest.
//   negative: a reshipped batch (same idempotency key) stays deduped — no
//             second journal row, no duplicate window rows.
// Requirements: `npm run build` first (imports dist/). Prints PASS/FAIL,
// exits non-zero on any failure.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "uw-validate-560-"));
const { SqliteStore } = await import("../dist/store.js");
const store = new SqliteStore(join(dir, "store.db"));

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const quotaObs = {
  node: "metewright-host",
  observations: [{
    idempotency_key: "v560-q1",
    observation_id: "obs-v560-q1",
    observed_at: "2026-12-09T11:00:00Z",
    identity: { provider: "command-code", account: "acct", seat: "primary", observer: { node: "metewright-host" } },
    signal: {
      type: "quota_usage", unit: "credits", window: { kind: "rolling", duration: "P7D" },
      facts: { used: 35.031, limit: 35, remaining: -0.031, limit_kind: "weekly", exceeded: true, reset_at: "2026-12-09T13:02:57Z" },
    },
  }],
};
const seatObs = {
  node: "metewright-host",
  observations: [{
    idempotency_key: "v560-s1",
    observation_id: "obs-v560-s1",
    observed_at: "2026-12-09T11:00:00Z",
    identity: { provider: "kimi", seat: "primary", observer: { node: "metewright-host" } },
    signal: { type: "seat_state", facts: { state: "exhausted", reason: "quota window exhausted", reset_at: "2026-12-10T12:12:09Z" } },
  }],
};
const detailObs = {
  node: "metewright-host",
  observations: [{
    idempotency_key: "v560-a1",
    observation_id: "obs-v560-a1",
    observed_at: "2026-12-09T11:00:00Z",
    identity: { provider: "claude", seat: "primary", observer: { node: "metewright-host" } },
    signal: { type: "account_details", unit: null, window: null, facts: { member_dashboard_available: false } },
  }],
};

try {
  store.ingestObservations(quotaObs);
  store.ingestObservations(seatObs);
  store.ingestObservations(detailObs);

  const win = store.nodeQuery("SELECT * FROM seat_quota_windows WHERE provider='command-code'", [])[0];
  check("quota window stores absolute counters", !!win && win.unit === "credits" && Math.abs(win.used_value - 35.031) < 1e-6 && win.limit_value === 35 && Math.abs(win.remaining + 0.031) < 1e-6);
  check("percent_used is a real percent for absolute rows", !!win && Math.abs(win.percent_used - 100.0886) < 0.01, win && `percent_used=${win.percent_used}`);
  check("quota window stores raw doc + parsed facts + observation link", !!win && JSON.parse(win.doc).signal.unit === "credits" && JSON.parse(win.facts).exceeded === true && win.observation_id === "obs-v560-q1");

  const seat = store.nodeQuery("SELECT * FROM seat_states WHERE provider='kimi'", [])[0];
  check("seat_state stores facts + doc + observation link", !!seat && seat.state === "exhausted" && JSON.parse(seat.facts).state === "exhausted" && JSON.parse(seat.doc).identity.provider === "kimi" && seat.observation_id === "obs-v560-s1");

  const latest = store.nodeQuery("SELECT * FROM seat_signal_latest WHERE signal_type='account_details'", [])[0];
  check("non-capacity signal lands in seat_signal_latest", !!latest && latest.provider === "claude" && JSON.parse(latest.doc).signal.facts.member_dashboard_available === false);

  const again = store.ingestObservations(quotaObs);
  check("reshipped batch stays deduped", again.duplicates === 1 && store.nodeQuery("SELECT * FROM observation_journal", []).length === 3 && store.nodeQuery("SELECT * FROM seat_quota_windows", []).length === 1);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(failed.length ? `\n${failed.length} check(s) FAILED` : "\nAll checks passed");
process.exit(failed.length ? 1 : 0);
