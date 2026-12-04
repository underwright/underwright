import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { rmSync } from "node:fs";
import { randomBytes, createHash } from "node:crypto";
import { SqliteStore } from "../src/store.js";
import { renderDashboard, renderNodesPage, enrollmentCountdown, parseTaskQuery, filterSortTasks, handleDashboardRequest } from "../src/dashboard.js";

const DB = "/tmp/uw-test-dashboard.db";
let store: SqliteStore;

beforeEach(() => {
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${DB}${suffix}`, { force: true });
  process.env.UNDERWRIGHT_POLICY = "/tmp/uw-no-policy.json";
  store = new SqliteStore(DB);
});
afterEach(() => store.close());

describe("dashboard data", () => {
  it("collects tasks with claims, active locks, open jobs and recent events", () => {
    const t = store.createTask({ title: "Dashboard task", ac_ids: ["a"], type: "triage", estimate: "S" });
    store.claimTask(t.id, "agent-A");
    store.claimResources(["src/*.ts"], "agent-A", t.id);
    store.submitJob({ agent_id: "agent-A", task_id: t.id, type: "test", command: "npm test" });

    const d = store.dashboard();
    expect(d.tasks).toContainEqual(expect.objectContaining({
      id: t.id, status: "claimed", claimed_by: "agent-A",
    }));
    expect(d.locks).toContainEqual(expect.objectContaining({ resource: "src/*.ts", agent_id: "agent-A" }));
    expect(d.jobs).toContainEqual(expect.objectContaining({ task_id: t.id, status: "queued", command: "npm test" }));
    expect(d.events.length).toBeGreaterThan(0);
  });

  it("excludes expired locks and finished jobs", () => {
    const t = store.createTask({ title: "x", ac_ids: ["a"], type: "triage", estimate: "S" });
    store.claimResources(["expired.ts"], "agent-A", t.id, -1);
    const job = store.submitJob({ agent_id: "agent-A", task_id: t.id, type: "test", command: "true" });
    const leased = store.nextJob("runner-A");
    store.finishJob(leased.id, "done", "ok", "runner-A", leased.lease_token);

    const d = store.dashboard();
    expect(d.locks).toEqual([]);
    expect(d.jobs).toEqual([]);
  });
});

describe("task list filters + sorting", () => {
  const tasks = [
    { id: "task-b", title: "Beta dashboard", status: "claimed", priority: 2, claimed_by: "agent-B", updated_at: "2026-01-02 00:00:00", blocked_artifacts: 0 },
    { id: "task-a", title: "Alpha board", status: "open", priority: 1, claimed_by: null, updated_at: "2026-01-01 00:00:00", blocked_artifacts: 0 },
    { id: "task-c", title: "Gamma fix", status: "blocked", priority: 3, claimed_by: "agent-C", updated_at: "2026-01-03 00:00:00", blocked_artifacts: 0 },
    { id: "task-d", title: "Delta escalated", status: "open", priority: 2, claimed_by: null, updated_at: "2026-01-04 00:00:00", blocked_artifacts: 1 },
    { id: "task-e", title: "Done thing", status: "done", priority: 1, claimed_by: null, updated_at: "2025-12-01 00:00:00", blocked_artifacts: 0 },
  ];
  const q = (over: Partial<{ status: string; q: string; sort: string }> = {}) => ({ status: "all", q: "", sort: "priority", ...over });
  const ids = (list: any[]) => list.map((t) => t.id);

  it("parses query params and falls back to defaults on unknown values", () => {
    expect(parseTaskQuery(new URL("http://x/board?status=open&q=%20board%20&sort=updated"))).toEqual({ status: "open", q: "board", sort: "updated" });
    expect(parseTaskQuery(new URL("http://x/board?status=bogus&sort=nope"))).toEqual({ status: "active", q: "", sort: "priority" });
  });

  it("defaults to active — every status except done — and isolates in_review", () => {
    expect(parseTaskQuery(new URL("http://x/board"))).toEqual({ status: "active", q: "", sort: "priority" });
    expect(ids(filterSortTasks(tasks, q({ status: "active" })))).toEqual(["task-a", "task-b", "task-d", "task-c"]);
    const withReview = [...tasks, { id: "task-f", title: "In review", status: "in_review", priority: 1, claimed_by: null, updated_at: "2026-01-05 00:00:00", blocked_artifacts: 0 }];
    expect(ids(filterSortTasks(withReview, q({ status: "in_review" })))).toEqual(["task-f"]);
    expect(ids(filterSortTasks(withReview, q({ status: "all" })))).toHaveLength(6);
  });

  it("filters by status, including blocked = status blocked or has escalations", () => {
    expect(ids(filterSortTasks(tasks, q({ status: "open" })))).toEqual(["task-a", "task-d"]);
    expect(ids(filterSortTasks(tasks, q({ status: "claimed" })))).toEqual(["task-b"]);
    expect(ids(filterSortTasks(tasks, q({ status: "done" })))).toEqual(["task-e"]);
    expect(ids(filterSortTasks(tasks, q({ status: "blocked" }))).sort()).toEqual(["task-c", "task-d"]);
  });

  it("searches id and title case-insensitively and combines with the status filter", () => {
    expect(ids(filterSortTasks(tasks, q({ q: "DASHBOARD" })))).toEqual(["task-b"]);
    expect(ids(filterSortTasks(tasks, q({ q: "task-a" })))).toEqual(["task-a"]);
    expect(ids(filterSortTasks(tasks, q({ status: "open", q: "delta" })))).toEqual(["task-d"]);
    expect(ids(filterSortTasks(tasks, q({ status: "done", q: "alpha" })))).toEqual([]);
  });

  it("sorts by priority, status, updated (newest first) and claimed_by (unclaimed last)", () => {
    expect(ids(filterSortTasks(tasks, q()))).toEqual(["task-a", "task-e", "task-b", "task-d", "task-c"]);
    // status alpha (blocked, claimed, done, open), priority within a status
    expect(ids(filterSortTasks(tasks, q({ sort: "status" })))).toEqual(["task-c", "task-b", "task-e", "task-a", "task-d"]);
    expect(ids(filterSortTasks(tasks, q({ sort: "updated" })))).toEqual(["task-d", "task-c", "task-b", "task-a", "task-e"]);
    // claimed names alpha, unclaimed last (by priority: a(1), e(1), d(2))
    expect(ids(filterSortTasks(tasks, q({ sort: "claimed_by" })))).toEqual(["task-b", "task-c", "task-a", "task-e", "task-d"]);
  });

  it("does not mutate the input array", () => {
    const copy = tasks.map((t) => t.id);
    filterSortTasks(tasks, q({ sort: "updated" }));
    expect(tasks.map((t) => t.id)).toEqual(copy);
  });

  it("renders the GET controls with the token as a hidden field when a task query is supplied", () => {
    const html = renderDashboard({ tasks }, { tasks: { query: q({ status: "open", q: "alpha" }), token: "s3cret" } });
    expect(html).toContain('<form class="inline task-filters" method="get" action="/board">');
    expect(html).toContain('<input type="hidden" name="token" value="s3cret">');
    expect(html).toContain('<option value="open" selected>');
    expect(html).toContain('value="alpha"');
    expect(html).toContain('<h2>Tasks <span class="count">1</span></h2>');
    expect(html).toContain("Alpha board");
    expect(html).not.toContain("Beta dashboard");
  });
});

describe("/board route with filters", () => {
  it("applies status/q/sort and preserves the token through the form", async () => {
    store.createTask({ title: "Dashboard filters work", ac_ids: ["a"], type: "triage", estimate: "S" });
    store.createTask({ title: "Unrelated chore", ac_ids: ["a"], type: "triage", estimate: "S" });
    const url = new URL("http://x/board?status=open&q=dashboard&sort=priority&token=tok123");
    const res = await handleDashboardRequest(store, "GET", url, new URLSearchParams(), "tok123");
    expect(res.html).toContain("Dashboard filters work");
    expect(res.html).not.toContain("Unrelated chore");
    expect(res.html).toContain('<input type="hidden" name="token" value="tok123">');
    expect(res.html).toContain('value="dashboard"');
  });
});

describe("dashboard rendering", () => {
  it("renders every required section with auto-refresh", () => {
    const html = renderDashboard({
      tasks: [{ id: "task-1", title: "Ship it", status: "open", priority: 1, claimed_by: null, lease_expires: null }],
      locks: [{ resource: "src/**", agent_id: "agent-A", task_id: "task-1", lease_expires: "2026-01-01T00:00:00.000Z" }],
      jobs: [{ id: "job-1", type: "test", task_id: "task-1", status: "queued", agent_id: "agent-A", command: "npm test", created_at: "2026-01-01 00:00:00" }],
      events: [{ created_at: "2026-01-01 00:00:00", actor: "agent-A", action: "claimed", entity_type: "task", entity_id: "task-1" }],
      job_counts: [{ status: "queued", n: 1 }],
    });

    expect(html).toContain('http-equiv="refresh"');
    expect(html).toContain("Tasks");
    expect(html).toContain("Active resource locks");
    expect(html).toContain("Open jobs");
    expect(html).toContain("Nodes");
    expect(html).toContain("Recent events");
    expect(html).toContain("Ship it");
    expect(html).toContain("src/**");
    expect(html).toContain("npm test");
  });

  it("escapes untrusted values and exposes no mutation form", () => {
    const html = renderDashboard({
      tasks: [{ id: "task-1", title: "<script>alert(1)</script>", status: "open", priority: 1 }],
    });

    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).not.toContain("<form");
  });
});

describe("/nodes enrollment UI (gh-70)", () => {
  const enroll = () => store.createNodeEnrollment({
    version: 1, name: "laptop-2", device_secret_hash: createHash("sha256").update(randomBytes(32)).digest("hex"),
    platform: "linux", arch: "x64", insecure_transport: true,
  });
  const post = (path: string, body: URLSearchParams, admin = true) =>
    handleDashboardRequest(store, "POST", new URL(`http://x${path}`), body, "tok", undefined, { admin });

  it("renders countdown text and flips to expired", () => {
    expect(enrollmentCountdown(new Date(Date.now() + 512000).toISOString())).toMatch(/^8m \d\ds$/);
    expect(enrollmentCountdown(new Date(Date.now() - 1000).toISOString())).toBe("expired");
    expect(enrollmentCountdown("not-a-date")).toBe("expired");
  });

  it("lists pending enrollments with device name, requested-at, countdown, and approve/reject forms", async () => {
    const e = enroll();
    const res = await handleDashboardRequest(store, "GET", new URL("http://x/nodes?token=tok"), new URLSearchParams(), "tok");
    expect(res.error).toBeUndefined();
    expect(res.html).toContain("Pending enrollments");
    expect(res.html).toContain(e.id);
    expect(res.html).toContain("laptop-2");
    expect(res.html).toContain("linux / x64");
    expect(res.html).toContain(`data-expires="${e.expires_at}"`);
    expect(res.html).toContain(`/nodes/enrollments/${e.id}/approve?token=tok`);
    expect(res.html).toContain(`/nodes/enrollments/${e.id}/reject?token=tok`);
    expect(res.html).toContain('name="code"');
    expect(res.html).toContain('name="kinds" value="launch-agent" checked');
    // The pending row is no longer listed as pending once approved.
    await store.approveNodeEnrollment(e.id, e.code, { allowed_task_types: [], workspace_ids: [] }, "admin");
    const after = await handleDashboardRequest(store, "GET", new URL("http://x/nodes"), new URLSearchParams());
    expect(after.html).not.toContain(`/nodes/enrollments/${e.id}/approve`);
    expect(after.html).toContain("approved");
  });

  it("approve POST validates the compare code, stores the submitted policy, and redirects", async () => {
    const e = enroll();
    const body = new URLSearchParams();
    body.set("code", "WRONG-CODE");
    const denied = await post(`/nodes/enrollments/${e.id}/approve`, body);
    expect(denied.status).toBe(409);
    expect(denied.error).toContain("unavailable");

    body.set("code", e.code);
    body.append("kinds", "launch-agent");
    body.append("kinds", "run-script");
    body.set("workspace_ids", "ws-1, ws-2");
    body.set("repository_ids", "repo-a");
    const ok = await post(`/nodes/enrollments/${e.id}/approve`, body);
    expect(ok.redirect).toBe("/nodes?token=tok");
    const node = store.listNodes()[0];
    expect(node.name).toBe("laptop-2");
    const row = (store as any).db.prepare("SELECT policy_json FROM nodes WHERE id=?").get(node.id);
    expect(JSON.parse(row.policy_json)).toEqual({
      allowed_task_types: ["launch-agent", "run-script"],
      workspace_ids: ["ws-1", "ws-2"],
      repository_ids: ["repo-a"],
      allow_remote_config: false,
    });
    expect(store.listNodeEnrollments()[0]).toMatchObject({ id: e.id, status: "approved", approved_by: "admin" });
  });

  it("reject POST marks the enrollment rejected", async () => {
    const e = enroll();
    const res = await post(`/nodes/enrollments/${e.id}/reject`, new URLSearchParams());
    expect(res.redirect).toBe("/nodes?token=tok");
    expect(store.listNodeEnrollments()[0].status).toBe("rejected");
    const again = await post(`/nodes/enrollments/${e.id}/reject`, new URLSearchParams());
    expect(again.status).toBe(409);
  });

  it("refuses enrollment mutations when no admin token is configured, same as the MCP admin tools", async () => {
    const e = enroll();
    const res = await post(`/nodes/enrollments/${e.id}/reject`, new URLSearchParams(), false);
    expect(res.status).toBe(503);
    expect(res.error).toContain("UNDERWRIGHT_TOKEN");
    expect(store.listNodeEnrollments()[0].status).toBe("pending");
  });

  it("rejects malformed enrollment ids and invalid policies", async () => {
    const e = enroll();
    const badId = await post(`/nodes/enrollments/..%2F..%2Fboard/approve`, new URLSearchParams({ code: e.code }));
    expect(badId.status).toBe(404);
    const body = new URLSearchParams({ code: e.code });
    body.append("kinds", "not-a-kind");
    const badPolicy = await post(`/nodes/enrollments/${e.id}/approve`, body);
    expect(badPolicy.status).toBe(400);
    expect(store.listNodeEnrollments()[0].status).toBe("pending");
  });

  it("renderNodesPage escapes device metadata", () => {
    const html = renderNodesPage(
      [{ id: "enroll-1", status: "pending", expires_at: new Date(Date.now() + 60000).toISOString(), created_at: "x",
         metadata_json: JSON.stringify({ name: "<b>evil</b>", platform: "p", arch: "a" }) }],
      [],
      { token: "t" },
    );
    expect(html).toContain("&lt;b&gt;evil&lt;/b&gt;");
    expect(html).not.toContain("<b>evil</b>");
  });
});
