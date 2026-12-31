// gh-797: heartbeat/capabilities are liveness samples on the node row, not audit
// events. Digest reads a time-bounded slice, and prune drops historical noise
// without touching task/job/claim rows. SQLite always; Postgres when
// UNDERWRIGHT_TEST_DATABASE_URL is set.
import { afterEach, describe, expect, it } from "vitest";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../src/store.js";
import { PgStore } from "../src/pstore.js";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

const pgUrl = process.env.UNDERWRIGHT_TEST_DATABASE_URL;
const backends: [string, () => Promise<any>][] = [["sqlite", async () => {
  const dir = mkdtempSync(join(tmpdir(), "uw-797-"));
  const store = new SqliteStore(join(dir, "store.db"));
  cleanup.push(() => store.close(), () => rmSync(dir, { recursive: true, force: true }));
  return store;
}]];
if (pgUrl) backends.push(["postgres", async () => {
  const store = await PgStore.connect(pgUrl);
  cleanup.push(() => store.close());
  return store;
}]);

const harness = (quota: "available" | "exhausted") => ({
  id: "claude", installed: true, auth_status: "ready" as const, quota: { state: quota },
});

async function enroll(store: any) {
  const name = `box-${randomUUID().slice(0, 8)}`;
  const secret = randomBytes(32).toString("hex");
  const e = await store.createNodeEnrollment({
    version: 1, name, platform: "linux", arch: "x64",
    device_secret_hash: createHash("sha256").update(secret).digest("hex"),
  });
  const { node_id } = await store.approveNodeEnrollment(
    e.id, e.code, { allowed_task_types: ["launch-agent", "run-script"], workspace_ids: ["ws"] }, "admin",
  );
  cleanup.push(() => store.revokeNode(node_id, "test-cleanup"));
  const { token } = await store.exchangeNodeEnrollment(e.id, secret);
  const { session_id } = await store.startNodeSession(token);
  return { node_id, name, token, session_id };
}

async function noiseCount(store: any, sinceIso: string) {
  const [row] = await store.nodeQuery(
    `SELECT COUNT(*) AS total,
            SUM(CASE WHEN entity_type='node' AND action IN ('heartbeat','capabilities') THEN 1 ELSE 0 END) AS noise
     FROM events WHERE created_at > ?`,
    [sinceIso],
  );
  const total = Number(row?.total ?? 0);
  const noise = Number(row?.noise ?? 0);
  return { total, noise, pct: total ? Math.round(100 * noise / total) : 0 };
}

describe.each(backends)("audit noise (%s)", (_name, open) => {
  it("keeps liveness on the node row and leaves task audit intact", async () => {
    const store = await open();
    const node = await enroll(store);
    const caps = await store.putNodeCapabilities(node.token, node.session_id, 1, { harnesses: [harness("available")] });
    expect(caps.error).toBeUndefined();
    const hb = await store.nodeHeartbeat(node.token, node.session_id, { capabilities_version: 1, phase: "idle" });
    expect(hb.error).toBeUndefined();
    expect(hb.node_id).toBe(node.node_id);
    const polled = await store.pollNodeJob(node.token, node.session_id, 0);
    expect(polled.empty).toBe(true);

    const fleet = (await store.fleetStatus()).nodes.find((n: any) => n.id === node.node_id);
    expect(fleet.liveness).toBe("online");
    expect(fleet.last_heartbeat_at).toBeTruthy();
    expect(fleet.poll_liveness).not.toBe("never");
    expect(fleet.last_poll_at).toBeTruthy();

    const nodeEvents = await store.nodeQuery(
      "SELECT action FROM events WHERE entity_type='node' AND entity_id=? AND action IN ('heartbeat','capabilities')",
      [node.node_id],
    );
    expect(nodeEvents).toEqual([]);

    const shifted = await store.putNodeCapabilities(node.token, node.session_id, 2, { harnesses: [harness("exhausted")] });
    expect(shifted.error).toBeUndefined();
    const quota = await store.nodeQuery(
      "SELECT action FROM events WHERE entity_type='node' AND entity_id=? AND action='quota_exhausted'",
      [node.node_id],
    );
    expect(quota).toHaveLength(1);

    const task = await store.createTask({ title: "keep me", ac_ids: ["a"], estimate: "S", type: "bug" });
    await store.claimTask(task.id, "agent-a");
    const claimed = await store.nodeQuery(
      "SELECT action FROM events WHERE entity_type='task' AND entity_id=? AND action='claimed'",
      [task.id],
    );
    expect(claimed).toHaveLength(1);

    const recent = new Date().toISOString();
    const old = new Date(Date.now() - 10 * 86400_000).toISOString();
    for (let i = 0; i < 30; i++) {
      await store.nodeQuery(
        "INSERT INTO events (entity_type, entity_id, action, actor, data, created_at) VALUES (?,?,?,?,?,?)",
        ["node", node.node_id, i % 5 === 0 ? "capabilities" : "heartbeat", node.node_id, "{}", recent],
      );
    }
    await store.nodeQuery(
      "INSERT INTO events (entity_type, entity_id, action, actor, data, created_at) VALUES (?,?,?,?,?,?)",
      ["task", "ancient", "created", "someone", "{}", old],
    );

    const digest = await store.digest({ since: "24h" });
    expect(digest.events.some((e: any) => e.action === "heartbeat" || e.action === "capabilities")).toBe(false);
    expect(digest.events.some((e: any) => e.entity_id === "ancient")).toBe(false);
    expect(digest.tasks_claimed.map((t: any) => t.id)).toContain(task.id);

    const before = await noiseCount(store, new Date(Date.now() - 86400_000).toISOString());
    expect(before.noise).toBe(30);
    expect(before.pct).toBeGreaterThanOrEqual(50);

    const pruned = await store.pruneAuditNoise("gh-797-test", { batch: 7, maxBatches: 20 });
    expect(pruned.deleted).toBe(30);
    expect(pruned.done).toBe(true);
    const after = await noiseCount(store, new Date(Date.now() - 86400_000).toISOString());
    expect(after.noise).toBe(0);
    expect(after.pct).toBeLessThan(50);

    const stillClaimed = await store.nodeQuery(
      "SELECT action FROM events WHERE entity_type='task' AND entity_id=? AND action='claimed'",
      [task.id],
    );
    expect(stillClaimed).toHaveLength(1);
    const ancient = await store.nodeQuery("SELECT action FROM events WHERE entity_id='ancient'", []);
    expect(ancient).toHaveLength(1);
    const pruneRows = await store.nodeQuery(
      "SELECT action, actor FROM events WHERE entity_type='audit' AND action='pruned'",
      [],
    );
    expect(pruneRows).toEqual([{ action: "pruned", actor: "gh-797-test" }]);

    const again = await store.pruneAuditNoise("gh-797-test", { batch: 7, maxBatches: 5 });
    expect(again).toMatchObject({ deleted: 0, done: true });
    const pruneRowsAfter = await store.nodeQuery(
      "SELECT action FROM events WHERE entity_type='audit' AND action='pruned'",
      [],
    );
    expect(pruneRowsAfter).toHaveLength(1);
  });
});
