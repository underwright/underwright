// gh-737: a Postgres 40P01 must never terminate the control plane, the
// node_workers ↔ task_dependencies lock inversion must be gone, and every
// deadlock must name its operation. The unit half runs everywhere; the
// fixture half needs a scratch Postgres in UNDERWRIGHT_TEST_DATABASE_URL
// (or DATABASE_URL) and is skipped without one.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { PgStore, pgInstrumented } from "../src/pstore.js";
import { currentPgOperation, installPgRejectionGuard, isTransientPgError, lockTablesSql, pgCallerFromStack, retryTransient, withPgOperation } from "../src/pg-ops.js";
import { guardedListener } from "../src/http-guard.js";
import { initTelemetry } from "../src/telemetry.js";
import { startLeaseSweeper, startOutboxDelivery } from "../src/sweeper.js";
import { startGithubSyncScheduler } from "../src/sync-scheduler.js";

const deadlock = () => Object.assign(new Error("deadlock detected"), { code: "40P01" });
const unhandled: unknown[] = [];
const onUnhandled = (r: unknown) => { unhandled.push(r); };
let telemetryDir: string;
let telemetryFile: string;
const telemetryLines = () => {
  try { return readFileSync(telemetryFile, "utf8").trim().split("\n").filter(Boolean).map(l => JSON.parse(l)); }
  catch { return []; }
};

beforeAll(() => {
  process.on("unhandledRejection", onUnhandled);
  telemetryDir = mkdtempSync(join(tmpdir(), "uw737-tel-"));
  telemetryFile = join(telemetryDir, "t.jsonl");
  initTelemetry({ backend: "file", file: telemetryFile });
});
afterAll(() => {
  process.off("unhandledRejection", onUnhandled);
  initTelemetry({ backend: "off" });
  rmSync(telemetryDir, { recursive: true, force: true });
});
afterEach(async () => {
  await new Promise(r => setTimeout(r, 10));
  // NEG guard: any floating rejection fails the run.
  expect(unhandled).toEqual([]);
});

describe("gh-737 pg-ops primitives", () => {
  it("classifies only 40P01/40001 as transient", () => {
    expect(isTransientPgError(deadlock())).toBe(true);
    expect(isTransientPgError({ code: "40001" })).toBe(true);
    expect(isTransientPgError({ code: "23505" })).toBe(false);
    expect(isTransientPgError(new Error("x"))).toBe(false);
    expect(isTransientPgError(undefined)).toBe(false);
  });

  it("emits LOCK TABLE in the canonical order whatever order callers list", () => {
    expect(lockTablesSql(["task_dependencies", "node_workers"])).toBe("LOCK TABLE node_workers, task_dependencies IN SHARE ROW EXCLUSIVE MODE");
    expect(lockTablesSql(["task_dependencies", "nodes", "node_enrollments"], "ROW EXCLUSIVE")).toBe("LOCK TABLE node_enrollments, nodes, task_dependencies IN ROW EXCLUSIVE MODE");
  });

  it("pstore takes every explicit table lock through lockTablesSql", () => {
    const src = readFileSync(new URL("../src/pstore.ts", import.meta.url), "utf8");
    expect(src.match(/LOCK TABLE/g) ?? []).toEqual([]);
    expect((src.match(/lockTablesSql\(/g) ?? []).length).toBeGreaterThanOrEqual(5);
  });

  it("retries a transient failure to completion and gives up on persistent ones", async () => {
    let n = 0;
    await expect(retryTransient(async () => { if (++n < 3) throw deadlock(); return "ok"; }, "test", 4, 1)).resolves.toBe("ok");
    expect(n).toBe(3);
    n = 0;
    await expect(retryTransient(async () => { n++; throw deadlock(); }, "test", 3, 1)).rejects.toMatchObject({ code: "40P01" });
    expect(n).toBe(3);
    n = 0;
    await expect(retryTransient(async () => { n++; throw Object.assign(new Error("dup"), { code: "23505" }); }, "test", 3, 1)).rejects.toMatchObject({ code: "23505" });
    expect(n).toBe(1);
  });

  it("nests operation labels and finds the PgStore caller on the stack", async () => {
    expect(currentPgOperation()).toBeUndefined();
    await withPgOperation("sweep", async () => {
      await new Promise(r => setTimeout(r, 1));
      expect(currentPgOperation()).toBe("sweep");
      withPgOperation("dispatch", () => expect(currentPgOperation()).toBe("sweep/dispatch"));
    });
    expect(pgCallerFromStack("Error\n    at retryTransient (x)\n    at PgStore.atomic (y)\n    at PgStore.renameTask (z)")).toBe("renameTask");
    expect(pgCallerFromStack("Error\n    at async PgStore.nodeTransaction (y)\n    at async PgStore.workerTool (z)")).toBe("workerTool");
  });

  it("instrumented begin retries 40P01 and tags telemetry with the operation", async () => {
    let attempts = 0;
    const fake: any = Object.assign(() => Promise.resolve([]), {
      begin: async (fn: any) => { attempts++; if (attempts === 1) throw deadlock(); return fn(fake); },
    });
    const sql = pgInstrumented(fake);
    const out = await withPgOperation("syncIssues", () => sql.begin(async () => "done"));
    expect(out).toBe("done");
    expect(attempts).toBe(2);
    const always: any = Object.assign(() => Promise.resolve([]), { begin: async () => { throw deadlock(); } });
    const err: any = await withPgOperation("worker-write", () => pgInstrumented(always).begin(async () => 1)).catch(e => e);
    expect(err.code).toBe("40P01");
    expect(err.uwOp).toBe("worker-write");
    const lines = telemetryLines();
    expect(lines.filter(l => l.name === "pg.tx_retry").map(l => l.op)).toEqual(expect.arrayContaining(["syncIssues", "worker-write"]));
    expect(lines.filter(l => l.name === "pg.query_error" && l.code === "40P01").every(l => l.op && l.op !== "unknown")).toBe(true);
  });

  it("renameTask locks node_workers before task_dependencies, before any write", async () => {
    const calls: string[] = [];
    const sql: any = Object.assign(() => Promise.resolve([]), {
      unsafe: (q: string) => { calls.push(q); return Promise.resolve(q.startsWith("SELECT id FROM tasks") && calls.filter(c => c.startsWith("SELECT id FROM tasks")).length === 1 ? [{ id: "old" }] : []); },
      json: (v: unknown) => v,
    });
    sql.begin = async (fn: any) => fn(sql);
    const store = new (PgStore as any)(sql);
    store.log = async () => {};
    await store.renameTask("old", "new", "test");
    expect(calls[0]).toBe("LOCK TABLE node_workers, task_dependencies IN SHARE ROW EXCLUSIVE MODE");
    expect(calls.findIndex(c => c.includes("UPDATE task_dependencies"))).toBeLessThan(calls.findIndex(c => c.includes("UPDATE node_workers")));
  });
});

describe("gh-737 no process exit on 40P01", () => {
  it("HTTP listener turns an escaped 40P01 into 503 and other errors into 500", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const server = createServer(guardedListener(async (req) => {
      if (req.url === "/deadlock") throw Object.assign(deadlock(), { uwOp: "worker-write/workerTool" });
      throw new Error("boom");
    }));
    await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as AddressInfo;
    try {
      const a = await fetch(`http://127.0.0.1:${port}/deadlock`);
      expect(a.status).toBe(503);
      expect(a.headers.get("retry-after")).toBe("1");
      const b = await fetch(`http://127.0.0.1:${port}/other`);
      expect(b.status).toBe(500);
      expect(errSpy.mock.calls.some(c => String(c[0]).includes("[op=worker-write/workerTool]"))).toBe(true);
    } finally {
      await new Promise(r => server.close(r));
      errSpy.mockRestore();
    }
  });

  it("process guard swallows a floating transient rejection and rethrows anything else", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const proc = new EventEmitter();
    installPgRejectionGuard(proc as any);
    expect(() => proc.emit("unhandledRejection", Object.assign(deadlock(), { uwOp: "sweep" }))).not.toThrow();
    expect(errSpy.mock.calls.some(c => String(c[0]).includes("in sweep"))).toBe(true);
    const bug = new TypeError("real bug");
    expect(() => proc.emit("unhandledRejection", bug)).toThrow(bug);
    errSpy.mockRestore();
  });

  it("every background loop degrades a 40P01 to onError and tags its operation", async () => {
    const seen: Record<string, string | undefined> = {};
    const errors: unknown[] = [];
    const fail = (name: string) => async () => { seen[name] = currentPgOperation(); throw deadlock(); };
    const stopSweep = startLeaseSweeper({
      sweepExpiredClaims: fail("claims") as any, sweepIdleDispatches: fail("idle") as any,
      sweepExpiredNodeJobs: fail("nodejobs") as any, sweepClosedTaskJobs: fail("closed") as any,
      reconcileInReview: fail("reconcile") as any, listNodes: fail("nodes") as any, log: fail("log") as any,
    }, 60_000, e => errors.push(e));
    const stopSync = startGithubSyncScheduler({ log: fail("synclog") } as any, fail("sync") as any,
      { policy: { github_sync: { enabled: true, repos: ["o/r"], interval_minutes: 60 } } as any, onError: e => errors.push(e) });
    const stopOutbox = startOutboxDelivery({} as any, 60_000, e => errors.push(e));
    await new Promise(r => setTimeout(r, 50));
    await Promise.all([stopSweep(), stopSync(), stopOutbox()]);
    expect(seen.claims).toBe("sweep");
    expect(seen.nodes).toBe("sweep");
    expect(seen.sync).toBe("syncIssues");
    expect(errors.length).toBeGreaterThanOrEqual(7);
    expect(errors.every(e => isTransientPgError(e) || /deadlock detected/.test(String((e as Error).message)))).toBe(true);
  });
});

const PG_URL = process.env.UNDERWRIGHT_TEST_DATABASE_URL ?? process.env.DATABASE_URL;

describe.skipIf(!PG_URL)("gh-737 Postgres fixture", () => {
  let store: any;
  let raw: postgres.Sql;
  const u = () => randomUUID().slice(0, 8);
  beforeEach(async () => {
    store = await PgStore.connect(PG_URL!);
    raw = postgres(PG_URL!, { max: 4, onnotice: () => {} });
  });
  afterEach(async () => {
    await store.close();
    await raw.end({ timeout: 1 });
  });

  /** Node-transaction-shaped writer: node_* locks first, task_dependencies
   *  last (nodeTransaction's order), with a pause in between to open the
   *  window the old renameTask fell into. Deliberately NOT retried, so a
   *  deadlock victim here surfaces as a test failure. */
  const nodeShaped = (pauseMs: number) => raw.begin(async sql => {
    await sql.unsafe("LOCK TABLE node_enrollments, nodes, node_tokens, node_workers IN SHARE ROW EXCLUSIVE MODE");
    await sql.unsafe(`SELECT pg_sleep(${pauseMs / 1000})`);
    await sql.unsafe("LOCK TABLE node_rate_limits, task_dependencies IN SHARE ROW EXCLUSIVE MODE");
    return "node-ok";
  });

  it("POS: renameTask concurrent with a node-shaped transaction does not deadlock", async () => {
    const errSpy = vi.spyOn(console, "error");
    const a = `dl-a-${u()}`, b = `dl-b-${u()}`, renamed = `dl-r-${u()}`;
    await store.createTask({ id: a, title: "blocker" });
    await store.createTask({ id: b, title: "dependent", blocked_by: [a] });
    const node = nodeShaped(400);
    await new Promise(r => setTimeout(r, 100));
    const [n, r] = await Promise.allSettled([node, store.renameTask(a, renamed, "test")]);
    expect(n).toMatchObject({ status: "fulfilled", value: "node-ok" });
    expect(r).toMatchObject({ status: "fulfilled", value: { id: renamed, from: a } });
    expect((await store.getTask(b)).blocked_by).toEqual([renamed]);
    expect(errSpy.mock.calls.filter(c => /40P01|deadlock/.test(String(c[0])))).toEqual([]);
    errSpy.mockRestore();
  });

  it("POS: concurrent sync-shaped renames, dependency edits and node-shaped writers all complete", async () => {
    const ids = Array.from({ length: 6 }, (_, i) => `dl-s${i}-${u()}`);
    for (const id of ids) await store.createTask({ id, title: id });
    const work: Promise<unknown>[] = [];
    for (let i = 0; i < ids.length; i += 2) {
      work.push(withPgOperation("syncIssues", () => store.renameTask(ids[i], `${ids[i]}-r`, "github-sync")));
      work.push(store.updateTask(ids[i + 1], { blocked_by: [`${ids[i]}-r`] }, "github-sync").catch(() => store.updateTask(ids[i + 1], { blocked_by: [] }, "github-sync")));
      work.push(nodeShaped(50));
    }
    const settled = await Promise.allSettled(work);
    expect(settled.filter(s => s.status === "rejected")).toEqual([]);
    for (let i = 0; i < ids.length; i += 2) expect(await store.getTask(`${ids[i]}-r`)).toBeTruthy();
    expect(await store.listTaskIds("open")).toEqual(expect.any(Array));
  });

  it("NEG: a server-raised 40P01 inside a store transaction is retried, then reported with its operation", async () => {
    const tag = `dl-inj-${u()}`;
    let attempts = 0;
    const inject = (sql: any) => sql.unsafe(`DO $$ BEGIN RAISE EXCEPTION 'injected deadlock ${tag}' USING ERRCODE = '40P01'; END $$`);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const once = await withPgOperation("dispatch", () => store.sql.begin(async (sql: any) => { if (++attempts === 1) await inject(sql); return "recovered"; }));
    expect(once).toBe("recovered");
    expect(attempts).toBe(2);
    const err: any = await withPgOperation("sweep", () => store.sql.begin(async (sql: any) => inject(sql))).catch((e: unknown) => e);
    expect(err.code).toBe("40P01");
    expect(err.uwOp).toMatch(/^sweep/);
    expect(errSpy.mock.calls.some(c => String(c[0]).includes("[op=sweep"))).toBe(true);
    errSpy.mockRestore();
    // The store is still usable after the failure.
    expect(await store.listTaskIds("open")).toEqual(expect.any(Array));
  });
});
