import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../src/store.js";

/** gh-101 (metewright): golden observation batch — the cross-repo contract
 *  fixture. Vendored copy of metewright's
 *  `examples/ship/golden-observation-batch.json`; refresh when the upstream
 *  fixture changes. Asserts the ship envelope lands on every projection the
 *  ingest path maintains. */

const batch = JSON.parse(
  readFileSync(join(__dirname, "fixtures", "metewright-observation-batch.json"), "utf8"),
);

function tempStore() {
  const dir = mkdtempSync(join(tmpdir(), "uw-mwcontract-"));
  const store = new SqliteStore(join(dir, "store.db"));
  return { store, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

describe("metewright golden observation batch contract", () => {
  it("accepts every member of the golden batch and dedupes on replay", () => {
    const { store, cleanup } = tempStore();
    try {
      const r = store.ingestObservations(batch);
      expect(r.accepted).toBe(5);
      const replay = store.ingestObservations(batch);
      expect(replay.accepted).toBe(0);
      expect(replay.duplicates).toBe(5);
    } finally {
      cleanup();
    }
  });

  it("projects quota_usage into seat_quota_windows with a real percent", () => {
    const { store, cleanup } = tempStore();
    try {
      store.ingestObservations(batch);
      const rows = store.nodeQuery(
        "SELECT * FROM seat_quota_windows WHERE provider='claude' AND seat='primary'", [],
      ) as any[];
      expect(rows).toHaveLength(1);
      expect(rows[0].percent_used).toBeCloseTo(73);
      expect(rows[0].reset_at).toBe("2026-12-11T01:00:00Z");
      expect(rows[0].remaining).toBe(27);
    } finally {
      cleanup();
    }
  });

  it("routes seat_state through recordSeatState with return ETA", () => {
    const { store, cleanup } = tempStore();
    try {
      store.ingestObservations(batch);
      const rows = store.nodeQuery(
        "SELECT * FROM seat_states WHERE provider='claude'", [],
      ) as any[];
      expect(rows).toHaveLength(1);
      expect(rows[0].state).toBe("exhausted");
      const etas = store.nodeQuery(
        "SELECT * FROM seat_return_estimates WHERE provider='claude'", [],
      ) as any[];
      expect(etas).toHaveLength(1);
      expect(etas[0].returns_at).toBe("2026-12-11T01:00:00Z");
      expect(etas[0].confidence).toBe("high");
    } finally {
      cleanup();
    }
  });

  it("projects every signal type into seat_signal_latest", () => {
    const { store, cleanup } = tempStore();
    try {
      store.ingestObservations(batch);
      const rows = store.nodeQuery(
        "SELECT DISTINCT signal_type FROM seat_signal_latest ORDER BY signal_type", [],
      ) as any[];
      expect(rows.map((r) => r.signal_type)).toEqual([
        "account_details",
        "collector_health",
        "failure_observation",
        "quota_usage",
        "seat_state",
      ]);
    } finally {
      cleanup();
    }
  });

  it("journals all members for downstream replay", () => {
    const { store, cleanup } = tempStore();
    try {
      store.ingestObservations(batch);
      const rows = store.nodeQuery("SELECT COUNT(*) AS n FROM observation_journal", []) as any[];
      expect(rows[0].n).toBe(5);
    } finally {
      cleanup();
    }
  });
});
