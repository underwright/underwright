import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { SqliteStore } from "../src/store.js";
import { getGithubSyncPolicy, type Policy } from "../src/policy.js";
import { startGithubSyncScheduler } from "../src/sync-scheduler.js";
import { initTelemetry } from "../src/telemetry.js";
import { syncIssues, type Issue } from "../src/github.js";
import { serve, serveHttp } from "../src/server.js";

const dirs: string[] = [];

const policyFor = (repos: string[], interval_minutes = 5): Policy => ({
  dod: {},
  enforcement: "observe",
  github_sync: { enabled: true, interval_minutes, repos },
});

function tempDir(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  initTelemetry({ backend: "off" });
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("github_sync policy", () => {
  it("stays off by default", () => {
    expect(getGithubSyncPolicy({ dod: {}, enforcement: "observe" })).toEqual({
      enabled: false,
      interval_minutes: 60,
      repos: [],
      primary_repo: null,
      issue_close: {},
    });
  });

  it("normalizes repos and the interval, dropping invalid entries", () => {
    expect(getGithubSyncPolicy({
      dod: {},
      enforcement: "observe",
      github_sync: {
        enabled: true,
        interval_minutes: 7,
        repos: [" acme/widgets ", "acme/widgets", "not-a-slug", 42 as unknown as string],
      },
    })).toEqual({ enabled: true, interval_minutes: 7, repos: ["acme/widgets"], primary_repo: null, issue_close: {} });
  });

  it("falls back to an hourly interval and stays off without valid repos", () => {
    expect(getGithubSyncPolicy({
      dod: {},
      enforcement: "observe",
      github_sync: { enabled: true, interval_minutes: 0, repos: ["bad repo"] },
    })).toEqual({ enabled: false, interval_minutes: 60, repos: [], primary_repo: null, issue_close: {} });
  });

  it("parses per-repo issue-close overrides and drops malformed repo keys", () => {
    expect(getGithubSyncPolicy({
      dod: {},
      enforcement: "observe",
      github_sync: {
        enabled: true,
        repos: ["covasant/Aura"],
        issue_close: {
          "covasant/Aura": { mode: "label_only", label: "pending-deploy", base: "develop" },
          "bad key": { mode: "never" },
          "*": { mode: "never" },
        },
      },
    }).issue_close).toEqual({
      "covasant/Aura": { mode: "label_only", label: "pending-deploy", base: "develop" },
      "*": { mode: "never", label: "pending-deploy", base: "" },
    });
  });
});

describe("github sync scheduler", () => {
  it("syncs every configured repo at startup and on the configured interval", async () => {
    vi.useFakeTimers();
    const store = new SqliteStore(":memory:");
    const sync = vi.fn().mockResolvedValue({ imported: 1 });
    const stop = startGithubSyncScheduler(store, sync, {
      policy: policyFor(["acme/one", "acme/two"], 5),
    });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(sync.mock.calls.map(call => call[1])).toEqual(["acme/one", "acme/two"]);
      expect(sync.mock.calls.map(call => call[2])).toEqual(["github-sync", "github-sync"]);
      await vi.advanceTimersByTimeAsync(299_999);
      expect(sync).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(sync).toHaveBeenCalledTimes(4);
      await stop();
      await vi.advanceTimersByTimeAsync(600_000);
      expect(sync).toHaveBeenCalledTimes(4);
      const events = store.auditLog(100).filter(e => e.entity_type === "github_sync");
      expect(events).toHaveLength(4);
      expect(events.every(e => e.action === "sync_completed" && e.actor === "github-sync")).toBe(true);
      const data = JSON.parse(events[0].data);
      expect(data).toMatchObject({ repo: "acme/two", imported: 1 });
    } finally {
      await stop();
      store.close();
    }
  });

  it("logs per-repo failures, reports them, and continues syncing other repos", async () => {
    vi.useFakeTimers();
    const store = new SqliteStore(":memory:");
    const onError = vi.fn();
    const sync = vi.fn(async (_store: unknown, repo: string) => {
      if (repo === "acme/broken") throw new Error("gh unavailable");
      return { imported: 2 };
    });
    const stop = startGithubSyncScheduler(store, sync, {
      policy: policyFor(["acme/broken", "acme/ok"]),
      onError,
    });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(sync).toHaveBeenCalledTimes(2);
      expect(onError.mock.calls.map(call => call[0].message)).toEqual(["gh unavailable"]);
      const events = store.auditLog(100).filter(e => e.entity_type === "github_sync");
      expect(events.map(e => [e.entity_id, e.action])).toEqual([
        ["acme/ok", "sync_completed"],
        ["acme/broken", "sync_failed"],
      ]);
      expect(JSON.parse(events[1].data)).toMatchObject({ error: "gh unavailable" });
    } finally {
      await stop();
      store.close();
    }
  });

  it("emits telemetry for both successful and failed runs", async () => {
    vi.useFakeTimers();
    const writes: string[] = [];
    const write = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);
    initTelemetry({ backend: "stdout" });
    const store = new SqliteStore(":memory:");
    const sync = vi.fn(async (_store: unknown, repo: string) => {
      if (repo === "acme/broken") throw new Error("gh down");
      return { imported: 1 };
    });
    const stop = startGithubSyncScheduler(store, sync, {
      policy: policyFor(["acme/broken", "acme/ok"]),
      onError: vi.fn(),
    });
    try {
      await vi.advanceTimersByTimeAsync(0);
      const events = writes.join("").split("\n").filter(Boolean).map(line => JSON.parse(line));
      expect(events).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: "github_sync_scheduler", status: "started" }),
        expect.objectContaining({ name: "github_sync", repo: "acme/ok", status: "ok", imported: 1 }),
        expect.objectContaining({ name: "github_sync", repo: "acme/broken", status: "error", error: "gh down" }),
      ]));
    } finally {
      await stop();
      store.close();
      initTelemetry({ backend: "off" });
      write.mockRestore();
    }
  });

  it("does not overlap ticks and waits for in-flight sync on shutdown", async () => {
    vi.useFakeTimers();
    const store = new SqliteStore(":memory:");
    let finish!: (value: { imported: number }) => void;
    const sync = vi.fn()
      .mockImplementationOnce(() => new Promise<{ imported: number }>(resolve => { finish = resolve; }))
      .mockResolvedValue({ imported: 0 });
    const stop = startGithubSyncScheduler(store, sync, { policy: policyFor(["acme/one"]) });
    try {
      expect(sync).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(300_000);
      expect(sync).toHaveBeenCalledTimes(1);
      finish({ imported: 1 });
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(300_000);
      expect(sync).toHaveBeenCalledTimes(2);
      await stop();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      await stop();
      store.close();
    }
  });

  it("starts no timer when the policy block is absent or disabled", async () => {
    vi.useFakeTimers();
    const store = new SqliteStore(":memory:");
    const sync = vi.fn().mockResolvedValue({ imported: 0 });
    const disabled = startGithubSyncScheduler(store, sync, {
      policy: { dod: {}, enforcement: "observe", github_sync: { enabled: false, repos: ["acme/one"] } },
    });
    await disabled();
    const absent = startGithubSyncScheduler(store, sync, { policy: { dod: {}, enforcement: "observe" } });
    await absent();
    expect(sync).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    store.close();
  });
});

it("imports a new issue within one interval without invoking the manual command", async () => {
  vi.useFakeTimers();
  vi.stubEnv("DATABASE_URL", "");
  vi.stubEnv("UNDERWRIGHT_TELEMETRY", "off");
  const dir = tempDir("uw-gh-sync-http-");
  const db = join(dir, "store.db");
  const policyPath = join(dir, "policy.json");
  writeFileSync(policyPath, JSON.stringify(policyFor(["acme/widgets"], 5)));
  vi.stubEnv("UNDERWRIGHT_POLICY", policyPath);
  const store = new SqliteStore(db);
  const issue: Issue = {
    number: 42,
    title: "fresh issue",
    body: "imported by the server timer",
    url: "https://github.com/acme/widgets/issues/42",
    state: "OPEN",
    labels: [],
  };
  let openIssues: Issue[] = [];
  const runner = vi.fn(async (cmd: string) => cmd.includes("--state open") ? openIssues : []);
  let http: Awaited<ReturnType<typeof serveHttp>> | undefined;
  try {
    http = await serveHttp(db, "127.0.0.1", 0, undefined, {
      githubSync: { issues: (s, repo) => syncIssues(s, repo, "github-sync", { runner }) },
    });
    expect(store.getTask("gh-42")).toBeNull();
    openIssues = [issue];
    await vi.advanceTimersByTimeAsync(300_000);
    expect(runner).toHaveBeenCalled();
    expect(store.getTask("gh-42")).toMatchObject({
      id: "gh-42",
      title: "[#42] fresh issue",
      spec_ref: issue.url,
      created_by: "github-sync",
    });
    const events = store.auditLog(100).filter(e => e.entity_type === "github_sync");
    expect(events.map(e => e.action)).toEqual(["sync_completed", "sync_completed"]);
    expect(JSON.parse(events[0].data)).toMatchObject({ repo: "acme/widgets", imported: 1 });
  } finally {
    if (http) {
      const closed = once(http, "close");
      http.close();
      await closed;
    }
    store.close();
  }
});

it("stdio serve starts the configured sync without a manual invocation", async () => {
  vi.useFakeTimers();
  vi.stubEnv("UNDERWRIGHT_TELEMETRY", "off");
  const dir = tempDir("uw-gh-sync-stdio-");
  const db = join(dir, "store.db");
  const policyPath = join(dir, "policy.json");
  writeFileSync(policyPath, JSON.stringify(policyFor(["acme/widgets"])));
  vi.stubEnv("UNDERWRIGHT_POLICY", policyPath);
  const store = new SqliteStore(db);
  const sync = vi.fn(async (s: SqliteStore) => {
    s.createTask({ id: "gh-9", title: "scheduled import" });
    return { imported: 1 };
  });
  let server: Awaited<ReturnType<typeof serve>> | undefined;
  try {
    server = await serve(db, { githubSync: { issues: sync } });
    expect(sync).toHaveBeenCalledWith(expect.anything(), "acme/widgets", "github-sync");
    expect(store.getTask("gh-9")).toMatchObject({ id: "gh-9" });
    expect(store.auditLog(100).filter(e => e.entity_type === "github_sync")).toHaveLength(1);
    await server.close();
    server = undefined;
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    if (server) await server.close();
    store.close();
  }
});
