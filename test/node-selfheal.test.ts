import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireDaemonLock } from "../src/node-run.js";
import { sweepStaleNodes } from "../src/sweeper.js";
import { handleNodeHttp } from "../src/node-http.js";
import { NODE_STALE_MS } from "../src/node-protocol.js";
import type { NodeCredential } from "../src/node-protocol.js";

// gh-651: node daemon self-healing (deploy/HA branch port). Two production
// outages motivated this: yoga's service crash-looped 15k times on a wedged
// holder's lockfile, and alandesktop's daemon sat polling a fenced standby
// for ~2h — alive, useless, invisible. Origin failover itself is HaClient's
// job (gh-266, covered in ha-client.test.ts); these tests pin the pieces
// this change adds: lock takeover, leader_url on fenced replies, and
// board-visible poll_stale events. The contact watchdog is exercised
// end-to-end by scripts/validate-node-selfheal.mjs.

const cleanup: (() => void)[] = [];
afterEach(() => { vi.useRealTimers(); cleanup.splice(0).reverse().forEach(f => f()); });
function tmp() {
  const dir = mkdtempSync(join(tmpdir(), "uw-selfheal-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const DEAD_PID = 99_999_999;
const CRED: NodeCredential = { version: 1, url: "http://primary:8741", node_id: "node-test", token: "uw_node_" + "a".repeat(64), expires_at: "2030-01-01T00:00:00.000Z", insecure_transport: true };

describe("daemon.lock liveness", () => {
  it("refuses takeover while a live holder's lock is fresh", () => {
    const dir = tmp();
    const first = acquireDaemonLock(dir);
    expect(() => acquireDaemonLock(dir, 60_000)).toThrow(/already running/);
    first.release();
  });

  it("reclaims the lock when the holder pid is dead", () => {
    const dir = tmp();
    writeFileSync(join(dir, "daemon.lock"), JSON.stringify({ pid: DEAD_PID, started_at: new Date().toISOString(), last_ok_at: new Date().toISOString() }));
    const lock = acquireDaemonLock(dir, 60_000);
    expect(JSON.parse(readFileSync(join(dir, "daemon.lock"), "utf8")).pid).toBe(process.pid);
    lock.release();
  });

  it("takes over a live holder whose last_ok_at is stale", () => {
    const dir = tmp();
    writeFileSync(join(dir, "daemon.lock"), JSON.stringify({ pid: process.pid, started_at: new Date(Date.now() - 3600_000).toISOString(), last_ok_at: new Date(Date.now() - 1200_000).toISOString() }));
    const lock = acquireDaemonLock(dir, 60_000);
    lock.release();
  });

  it("takes over a holder that never recorded contact past the stale window", () => {
    const dir = tmp();
    writeFileSync(join(dir, "daemon.lock"), JSON.stringify({ pid: process.pid, started_at: new Date(Date.now() - 1200_000).toISOString(), last_ok_at: null }));
    const lock = acquireDaemonLock(dir, 60_000);
    lock.release();
  });

  it("refuses a live holder still inside its startup window (no contact yet)", () => {
    const dir = tmp();
    writeFileSync(join(dir, "daemon.lock"), JSON.stringify({ pid: process.pid, started_at: new Date().toISOString(), last_ok_at: null }));
    expect(() => acquireDaemonLock(dir, 60_000)).toThrow(/already running/);
  });

  it("legacy numeric lock with a live pid still refuses; dead pid is reclaimed", () => {
    const dir = tmp();
    writeFileSync(join(dir, "daemon.lock"), String(process.pid));
    expect(() => acquireDaemonLock(dir, 60_000)).toThrow(/already running/);
    writeFileSync(join(dir, "daemon.lock"), String(DEAD_PID));
    const lock = acquireDaemonLock(dir, 60_000);
    lock.release();
  });

  it("noteContact stamps last_ok_at for takeover decisions", () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.now());
    const dir = tmp();
    const lock = acquireDaemonLock(dir);
    lock.noteContact();
    vi.setSystemTime(Date.now() + 11_000);
    lock.noteContact();
    const record = JSON.parse(readFileSync(join(dir, "daemon.lock"), "utf8"));
    expect(record.pid).toBe(process.pid);
    expect(record.last_ok_at).toBeTruthy();
    lock.release();
  });
});

function fakeNodeReq(body: any, url = "/nodes/v1/session") {
  return {
    url, method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + CRED.token },
    socket: { remoteAddress: "127.0.0.1" },
    destroy: () => undefined,
    async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)); },
  } as any;
}
function fakeRes() {
  const res: any = { status: 0, body: "", headersSent: false, destroyed: false, writableEnded: false };
  res.writeHead = (s: number) => { res.status = s; res.headersSent = true; return res; };
  res.end = (b?: string) => { res.body = b ?? ""; };
  res.once = () => res;
  res.off = () => res;
  res.on = () => res;
  return res;
}

describe("fenced write → not-leader response", () => {
  it("answers 503 with leader_url when the store throws a fenced error", async () => {
    const store: any = {
      startNodeSession: async () => { throw new Error("fenced: role x is not the leader (holder alandesktop)"); },
      leaderHint: async () => "http://leader:8741",
    };
    const res = fakeRes();
    await handleNodeHttp(store, fakeNodeReq({ version: 1 }), res, true);
    expect(res.status).toBe(503);
    const body = JSON.parse(res.body);
    expect(body.error).toBe("not leader");
    expect(body.leader_url).toBe("http://leader:8741");
  });

  it("answers 503 not-leader without a hint when none is resolvable", async () => {
    const store: any = { startNodeSession: async () => { throw new Error("fenced: no leader for domain underwright"); } };
    const res = fakeRes();
    await handleNodeHttp(store, fakeNodeReq({ version: 1 }), res, true);
    expect(res.status).toBe(503);
    expect(JSON.parse(res.body).error).toBe("not leader");
    expect(JSON.parse(res.body).leader_url).toBeUndefined();
  });

  it("non-fenced store errors still map to a generic 500", async () => {
    const store: any = { startNodeSession: async () => { throw new Error("disk full"); } };
    const res = fakeRes();
    await handleNodeHttp(store, fakeNodeReq({ version: 1 }), res, true);
    expect(res.status).toBe(500);
    expect(JSON.parse(res.body).error).toBe("node request failed");
  });
});

describe("poll_stale board events", () => {
  const silent = new Date(Date.now() - NODE_STALE_MS - 60_000).toISOString();
  it("emits one event per stale episode and clears on recovery", async () => {
    const logged: any[] = [];
    const node = { id: "node-1", name: "yoga", state: "approved", last_poll_at: silent, liveness: "silent" };
    const store: any = { listNodes: async () => [node], log: async (...a: any[]) => { logged.push(a); } };
    const errs: any[] = [];
    await sweepStaleNodes(store, e => errs.push(e));
    await sweepStaleNodes(store, e => errs.push(e));
    expect(logged).toHaveLength(1);
    expect(logged[0][0]).toBe("node");
    expect(logged[0][2]).toBe("poll_stale");
    // node polls again → episode clears; going stale again re-alerts
    node.last_poll_at = new Date().toISOString();
    await sweepStaleNodes(store, e => errs.push(e));
    node.last_poll_at = silent;
    await sweepStaleNodes(store, e => errs.push(e));
    expect(logged).toHaveLength(2);
    expect(errs).toHaveLength(0);
  });

  it("skips nodes that are not approved or never polled", async () => {
    const logged: any[] = [];
    const store: any = { listNodes: async () => [
      { id: "n1", state: "pending", last_poll_at: silent },
      { id: "n2", state: "approved", last_poll_at: null },
      { id: "n3", state: "revoked", last_poll_at: silent },
    ], log: async (...a: any[]) => { logged.push(a); } };
    await sweepStaleNodes(store, () => undefined);
    expect(logged).toHaveLength(0);
  });
});
