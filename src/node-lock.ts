/** gh-582: single-daemon lock for a node state directory.
 *
 * The lock is a pid file (`daemon.lock`). A bare "is the pid alive" check is
 * not enough: after a host/WSL reboot the file survives, the pid namespace
 * resets, and an unrelated process can land on the recorded pid — the daemon
 * then refuses to start forever. So before refusing we verify the holder's
 * identity:
 *
 *  - The lock records `{pid, start}` where `start` is the holder's kernel
 *    start time (`/proc/<pid>/stat` field 22). A live pid whose start time
 *    differs is a recycled pid → stale.
 *  - Legacy locks (bare pid, written by older daemons) have no start time.
 *    The holder must look like an underwright `node run` process
 *    (`/proc/<pid>/cmdline`) and must have started before the lock file was
 *    written (lock mtime). Otherwise → stale.
 *
 * Non-/proc platforms (macOS, Windows): identity cannot be observed, so the
 * fallback is liveness only — a live pid refuses, a dead pid (ESRCH) is
 * reclaimed. If a recycled pid blocks startup there, delete `daemon.lock`.
 */
import { closeSync, existsSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const DAEMON_LOCK_FILE = "daemon.lock";
const ALREADY_RUNNING = "node daemon already running";
/** Linux USER_HZ — the unit of /proc/<pid>/stat starttime; 100 on every mainstream kernel. */
const CLK_TCK = 100;

export interface DaemonLockOptions {
  /** Root of the proc filesystem; override only in tests. */
  procRoot?: string;
  log?: (line: string) => void;
}

interface LockContent { pid: number; start?: string }
type Verdict = { live: true; why: string } | { live: false; why: string; identity: string };

function parseLock(raw: string): LockContent | undefined {
  const text = raw.trim();
  if (!text) return undefined;
  if (text.startsWith("{")) {
    try {
      const v = JSON.parse(text);
      const pid = Number(v?.pid);
      return Number.isInteger(pid) && pid > 0 ? { pid, start: typeof v.start === "string" ? v.start : undefined } : undefined;
    } catch { return undefined; }
  }
  const pid = Number(text);
  return Number.isInteger(pid) && pid > 0 ? { pid } : undefined;
}

function readProc(procRoot: string, pid: number, file: string): string | undefined {
  try { return readFileSync(join(procRoot, String(pid), file), "utf8"); } catch { return undefined; }
}

/** Kernel start time of `pid` in clock ticks since boot, or undefined. */
export function procStartTicks(pid: number, procRoot = "/proc"): string | undefined {
  const stat = readProc(procRoot, pid, "stat");
  if (!stat) return undefined;
  // comm (field 2) may contain spaces/parens; fields resume after the last ") ".
  const rest = stat.slice(stat.lastIndexOf(") ") + 2).split(" ");
  return rest[19]; // field 22 overall
}

function procArgv(pid: number, procRoot: string): string[] | undefined {
  const raw = readProc(procRoot, pid, "cmdline");
  return raw === undefined ? undefined : raw.split("\0").filter(Boolean);
}

/** True when argv looks like `<node> <underwright entry> node run ...`. */
export function isNodeDaemonArgv(argv: string[]): boolean {
  const entry = argv.some(a => /underwright/i.test(a) || /(^|\/)cli\.m?js$/.test(a));
  const nodeRun = argv.some((a, i) => i > 0 && a === "node" && argv[i + 1] === "run");
  return entry && nodeRun;
}

function describe(pid: number, procRoot: string): string {
  const argv = procArgv(pid, procRoot);
  if (argv?.length) return `cmdline=${JSON.stringify(argv.join(" ").slice(0, 200))}`;
  const comm = readProc(procRoot, pid, "comm")?.trim();
  return comm ? `comm=${JSON.stringify(comm)}` : "identity=unreadable";
}

function bootTimeMs(procRoot: string): number | undefined {
  let stat: string | undefined;
  try { stat = readFileSync(join(procRoot, "stat"), "utf8"); } catch { return undefined; }
  const m = stat.match(/^btime (\d+)$/m);
  return m ? Number(m[1]) * 1000 : undefined;
}

function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (e: any) { return e?.code !== "ESRCH"; } // EPERM: alive, another user's
}

function judge(lock: LockContent, lockPath: string, procRoot: string): Verdict {
  const { pid } = lock;
  if (!isAlive(pid)) return { live: false, why: "pid not running", identity: "none" };
  if (!existsSync(join(procRoot, "self", "stat"))) return { live: true, why: "pid alive (no /proc: liveness-only fallback)" };
  const start = procStartTicks(pid, procRoot);
  if (start === undefined) return { live: true, why: "pid alive, /proc entry unreadable (hidepid?)" };
  if (lock.start !== undefined) {
    return lock.start === start
      ? { live: true, why: "pid and start time match lock" }
      : { live: false, why: `pid recycled (start ${start} != locked ${lock.start})`, identity: describe(pid, procRoot) };
  }
  // Legacy bare-pid lock: require a daemon-shaped process that predates the lock.
  const argv = procArgv(pid, procRoot);
  if (argv && argv.length && !isNodeDaemonArgv(argv)) {
    return { live: false, why: "pid is not an underwright node daemon", identity: describe(pid, procRoot) };
  }
  const boot = bootTimeMs(procRoot);
  if (boot !== undefined) {
    const startedMs = boot + (Number(start) / CLK_TCK) * 1000;
    let mtime: number | undefined;
    try { mtime = statSync(lockPath).mtimeMs; } catch { /* raced */ }
    if (mtime !== undefined && startedMs > mtime + 2000) {
      return { live: false, why: `pid started after lock was written (${new Date(startedMs).toISOString()} > ${new Date(mtime).toISOString()})`, identity: describe(pid, procRoot) };
    }
  }
  return { live: true, why: "legacy lock held by an underwright node daemon" };
}

/** Acquire `<dir>/daemon.lock`; throws `node daemon already running` when a
 *  verified peer holds it. Returns the release function. */
export function acquireDaemonLock(dir: string, opts: DaemonLockOptions = {}): () => void {
  const procRoot = opts.procRoot ?? "/proc";
  const log = opts.log ?? ((line: string) => console.error(line));
  const path = join(dir, DAEMON_LOCK_FILE);
  if (existsSync(path)) {
    let raw = "";
    try { raw = readFileSync(path, "utf8"); } catch { /* raced away */ }
    const lock = parseLock(raw);
    // Our own pid is judged too: after a reboot this daemon can land on the
    // pid the previous boot recorded, and the start time tells them apart.
    if (lock) {
      const verdict = judge(lock, path, procRoot);
      if (verdict.live) throw new Error(ALREADY_RUNNING);
      log(`[underwright-node] stale ${DAEMON_LOCK_FILE}: pid ${lock.pid} — ${verdict.why}; observed ${verdict.identity}; reclaiming`);
    } else if (!lock && raw.trim()) {
      log(`[underwright-node] stale ${DAEMON_LOCK_FILE}: unparseable content ${JSON.stringify(raw.trim().slice(0, 64))}; reclaiming`);
    }
    try { unlinkSync(path); } catch { /* replaced */ }
  }
  let fd: number;
  try { fd = openSync(path, "wx", 0o600); }
  catch (e: any) { if (e?.code === "EEXIST") throw new Error(ALREADY_RUNNING); throw e; }
  const content: LockContent = { pid: process.pid, start: procStartTicks(process.pid, procRoot) };
  try { writeFileSync(fd, JSON.stringify(content)); } finally { closeSync(fd); }
  return () => {
    try {
      if (parseLock(readFileSync(path, "utf8"))?.pid === process.pid) unlinkSync(path);
    } catch { /* shutdown */ }
  };
}
