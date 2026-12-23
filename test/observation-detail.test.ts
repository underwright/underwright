import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../src/store.js";

/** gh-560: seat projections keep the full observation — parsed counters
 *  (unit/used/limit/remaining/facts) plus the raw doc — and percent_used is a
 *  real percent for absolute-unit rows. */

function tempStore() {
  const dir = mkdtempSync(join(tmpdir(), "uw-obsdetail-"));
  const store = new SqliteStore(join(dir, "store.db"));
  return { store, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const base = {
  node: "metewright-host",
};

function quotaObs(over: Record<string, unknown> = {}, key = "q1") {
  return {
    ...base,
    observations: [{
      idempotency_key: key,
      observation_id: `obs-${key}`,
      observed_at: "2026-12-09T11:00:00Z",
      identity: { provider: "command-code", account: "acct", seat: "primary", observer: { node: "metewright-host" } },
      signal: {
        type: "quota_usage", unit: "credits", window: { kind: "rolling", duration: "P7D" },
        facts: { used: 35.031, limit: 35, remaining: -0.031, limit_kind: "weekly", exceeded: true, reset_at: "2026-12-09T13:02:57Z" },
        ...over,
      },
    }],
  };
}

describe("gh-560 observation detail projections", () => {
  it("projects absolute-unit counters + raw doc into seat_quota_windows", () => {
    const { store, cleanup } = tempStore();
    try {
      const r = store.ingestObservations(quotaObs());
      expect(r.accepted).toBe(1);
      const rows = store.nodeQuery(
        "SELECT * FROM seat_quota_windows WHERE provider='command-code'", [],
      ) as any[];
      expect(rows).toHaveLength(1);
      const row = rows[0];
      expect(row.unit).toBe("credits");
      expect(row.used_value).toBeCloseTo(35.031);
      expect(row.limit_value).toBe(35);
      expect(row.remaining).toBeCloseTo(-0.031);
      // real percent for an absolute-unit row, not the raw credit count:
      expect(row.percent_used).toBeCloseTo(100.09, 1);
      expect(row.reset_at).toBe("2026-12-09T13:02:57Z");
      expect(row.observation_id).toBe("obs-q1");
      expect(JSON.parse(row.facts).exceeded).toBe(true);
      expect(JSON.parse(row.doc).signal.unit).toBe("credits");
    } finally { cleanup(); }
  });

  it("keeps legacy percent-shaped facts working (no limit → used verbatim)", () => {
    const { store, cleanup } = tempStore();
    try {
      store.ingestObservations(quotaObs({ type: "quota_usage", window: { duration: "PT5H" }, facts: { used: 91, limit_kind: "tokens", reset_at: "2026-12-09T13:00:00Z" } }, "q-legacy"));
      const row = (store.nodeQuery("SELECT * FROM seat_quota_windows WHERE observation_id='obs-q-legacy'", []) as any[])[0];
      expect(row.percent_used).toBe(91);
      expect(row.limit_value).toBeNull();
    } finally { cleanup(); }
  });

  it("stores facts + raw doc on seat_states rows", () => {
    const { store, cleanup } = tempStore();
    try {
      store.ingestObservations({
        ...base,
        observations: [{
          idempotency_key: "s1", observation_id: "obs-s1", observed_at: "2026-12-09T11:00:00Z",
          identity: { provider: "kimi", seat: "primary", observer: { node: "metewright-host" } },
          signal: { type: "seat_state", facts: { state: "exhausted", reason: "Kimi quota window exhausted (provider API)", reset_at: "2026-12-10T12:12:09Z" } },
        }],
      });
      const row = (store.nodeQuery("SELECT * FROM seat_states WHERE provider='kimi'", []) as any[])[0];
      expect(row.state).toBe("exhausted");
      expect(row.observation_id).toBe("obs-s1");
      expect(JSON.parse(row.facts).state).toBe("exhausted");
      expect(JSON.parse(row.doc).identity.provider).toBe("kimi");
    } finally { cleanup(); }
  });

  it("upserts every signal type into seat_signal_latest (account_details included)", () => {
    const { store, cleanup } = tempStore();
    try {
      store.ingestObservations({
        ...base,
        observations: [{
          idempotency_key: "a1", observation_id: "obs-a1", observed_at: "2026-12-09T11:00:00Z",
          identity: { provider: "claude", seat: "primary", observer: { node: "metewright-host" } },
          signal: { type: "account_details", unit: null, window: null, facts: { member_dashboard_available: false, spend: { enabled: false } } },
        }],
      });
      store.ingestObservations(quotaObs());
      const rows = store.nodeQuery("SELECT * FROM seat_signal_latest ORDER BY provider", []) as any[];
      expect(rows).toHaveLength(2);
      const ad = rows.find((r) => r.signal_type === "account_details");
      expect(ad.provider).toBe("claude");
      expect(ad.observation_id).toBe("obs-a1");
      expect(JSON.parse(ad.doc).signal.facts.member_dashboard_available).toBe(false);
    } finally { cleanup(); }
  });

  it("dedups by idempotency key — a reshipped batch does not double-count", () => {
    const { store, cleanup } = tempStore();
    try {
      expect(store.ingestObservations(quotaObs()).accepted).toBe(1);
      const again = store.ingestObservations(quotaObs());
      expect(again.accepted).toBe(0);
      expect(again.duplicates).toBe(1);
      expect((store.nodeQuery("SELECT * FROM seat_quota_windows", []) as any[]).length).toBe(1);
      expect((store.nodeQuery("SELECT * FROM observation_journal", []) as any[]).length).toBe(1);
    } finally { cleanup(); }
  });
});
