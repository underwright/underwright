// gh-582: daemon.lock identity — a recycled pid must not block startup.
import { afterEach, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireDaemonLock, isNodeDaemonArgv, procStartTicks } from "../src/node-lock.js";

const hasProc = existsSync("/proc/self/stat");
const children: ChildProcess[] = [];
const dirs: string[] = [];
afterEach(() => { for (const c of children.splice(0)) c.kill("SIGKILL"); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function tmp() { const d = mkdtempSync(join(tmpdir(), "uw-lock-")); dirs.push(d); return d; }
function child(args: string[]) { const c = spawn(process.execPath, args, { stdio: "ignore" }); children.push(c); return c; }
const idle = ["-e", "setInterval(()=>{},1000)"];
async function waitProc(pid: number) { for (let i = 0; i < 50 && !procStartTicks(pid); i++) await new Promise(r => setTimeout(r, 20)); }

describe("acquireDaemonLock (gh-582)", () => {
  it("writes {pid,start} and releases only its own lock", () => {
    const dir = tmp();
    const release = acquireDaemonLock(dir, { log: () => {} });
    const lock = JSON.parse(readFileSync(join(dir, "daemon.lock"), "utf8"));
    expect(lock.pid).toBe(process.pid);
    if (hasProc) expect(lock.start).toBe(procStartTicks(process.pid));
    release();
    expect(existsSync(join(dir, "daemon.lock"))).toBe(false);
  });

  it("refuses a second acquire while the live holder's identity matches", () => {
    const dir = tmp();
    const release = acquireDaemonLock(dir, { log: () => {} });
    expect(() => acquireDaemonLock(dir, { log: () => {} })).toThrow("node daemon already running");
    release();
  });

  it.runIf(hasProc)("reclaims a legacy bare-pid lock held by an unrelated live process, and logs pid + identity", async () => {
    const dir = tmp();
    const other = child(idle);
    await waitProc(other.pid!);
    writeFileSync(join(dir, "daemon.lock"), String(other.pid));
    const logs: string[] = [];
    const release = acquireDaemonLock(dir, { log: l => logs.push(l) });
    expect(JSON.parse(readFileSync(join(dir, "daemon.lock"), "utf8")).pid).toBe(process.pid);
    expect(logs.join("\n")).toMatch(new RegExp(`stale daemon\\.lock: pid ${other.pid} — pid is not an underwright node daemon; observed cmdline=`));
    expect(logs.join("\n")).toContain("setInterval");
    release();
  });

  it.runIf(hasProc)("reclaims a {pid,start} lock whose pid is alive but started at a different time (recycled)", async () => {
    const dir = tmp();
    const other = child([...idle, "/opt/underwright/dist/cli.js", "node", "run"]);
    await waitProc(other.pid!);
    writeFileSync(join(dir, "daemon.lock"), JSON.stringify({ pid: other.pid, start: "1" }));
    const logs: string[] = [];
    acquireDaemonLock(dir, { log: l => logs.push(l) })();
    expect(logs[0]).toMatch(/pid recycled/);
  });

  it.runIf(hasProc)("still refuses a legacy lock held by a live underwright `node run` process", async () => {
    const dir = tmp();
    const daemon = child([...idle, "/opt/underwright/dist/cli.js", "node", "run", "--dir", dir]);
    await waitProc(daemon.pid!);
    writeFileSync(join(dir, "daemon.lock"), String(daemon.pid));
    expect(() => acquireDaemonLock(dir, { log: () => {} })).toThrow("node daemon already running");
  });

  it.runIf(hasProc)("still refuses a {pid,start} lock whose start time matches", async () => {
    const dir = tmp();
    const daemon = child(idle);
    await waitProc(daemon.pid!);
    writeFileSync(join(dir, "daemon.lock"), JSON.stringify({ pid: daemon.pid, start: procStartTicks(daemon.pid!) }));
    expect(() => acquireDaemonLock(dir, { log: () => {} })).toThrow("node daemon already running");
  });

  it.runIf(hasProc)("reclaims a legacy daemon-shaped lock whose holder started after the lock was written", async () => {
    const dir = tmp();
    const daemon = child([...idle, "/opt/underwright/dist/cli.js", "node", "run"]);
    await waitProc(daemon.pid!);
    const path = join(dir, "daemon.lock");
    writeFileSync(path, String(daemon.pid));
    const past = new Date(Date.now() - 3600_000);
    utimesSync(path, past, past); // lock from "before the reboot"
    const logs: string[] = [];
    acquireDaemonLock(dir, { log: l => logs.push(l) })();
    expect(logs[0]).toMatch(/started after lock was written/);
  });

  it("reclaims a lock whose pid is dead", async () => {
    const dir = tmp();
    const c = child(["-e", ""]);
    await new Promise(r => c.on("exit", r));
    writeFileSync(join(dir, "daemon.lock"), String(c.pid));
    const logs: string[] = [];
    acquireDaemonLock(dir, { log: l => logs.push(l) })();
    expect(logs[0]).toMatch(new RegExp(`pid ${c.pid} — pid not running`));
  });

  it("non-/proc fallback: a live pid refuses (liveness only), a dead pid is reclaimed", async () => {
    const dir = tmp();
    const noProc = join(dir, "no-proc");
    const other = child(idle);
    writeFileSync(join(dir, "daemon.lock"), String(other.pid));
    expect(() => acquireDaemonLock(dir, { procRoot: noProc, log: () => {} })).toThrow("node daemon already running");
    other.kill("SIGKILL");
    await new Promise(r => other.on("exit", r));
    const release = acquireDaemonLock(dir, { procRoot: noProc, log: () => {} });
    expect(JSON.parse(readFileSync(join(dir, "daemon.lock"), "utf8"))).toEqual({ pid: process.pid });
    release();
  });

  it("isNodeDaemonArgv matches the unit's argv shape only", () => {
    expect(isNodeDaemonArgv(["node", "/usr/local/bin/underwright", "node", "run"])).toBe(true);
    expect(isNodeDaemonArgv(["/usr/bin/node", "/home/a/underwright/dist/cli.js", "node", "run", "--dir", "/x"])).toBe(true);
    expect(isNodeDaemonArgv(["tokio-rt-worker"])).toBe(false);
    expect(isNodeDaemonArgv(["node", "/usr/local/bin/underwright", "serve"])).toBe(false);
    expect(isNodeDaemonArgv(["sleep", "60"])).toBe(false);
  });
});
