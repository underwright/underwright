/** gh-379: the node poll loop must back off exponentially on HTTP error
 *  responses instead of hot-spinning, honor retry-after, tolerate empty
 *  error bodies, and stop counting errors as `empty` in telemetry. */
import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:http";
import { saveNodeCredential } from "../src/node-client.js";
import { runNode } from "../src/node-run.js";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { vi.useRealTimers(); for (const f of cleanup.splice(0).reverse()) await f(); });

type PollHandler = (count: number) => { status: number; body?: unknown; headers?: Record<string, string> };

async function stubPlane(poll: PollHandler, events: Array<{ type: string; ms?: number; status?: number }>) {
  let polls = 0;
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", c => body += c);
    req.on("end", () => {
      if (req.url === "/nodes/v1/session") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ session_id: "stub-session", policy: {} }));
        return;
      }
      if (req.url === "/nodes/v1/poll") {
        polls += 1;
        const out = poll(polls);
        events.push({ type: "poll", status: out.status });
        res.writeHead(out.status, { "content-type": "application/json", ...(out.headers ?? {}) });
        res.end(out.body === undefined ? "" : JSON.stringify(out.body));
        return;
      }
      // heartbeat / capabilities / anything else: benign 200
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  cleanup.push(() => new Promise<void>(r => { server.close(() => r()); server.closeAllConnections(); }));
  return { server, events, pollCount: () => polls };
}

function nodeDir(url: string) {
  const dir = mkdtempSync(join(tmpdir(), "uw-gh379-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  saveNodeCredential({
    version: 1, url, node_id: "stub-node", token: "uw_node_" + "a".repeat(64),
    expires_at: new Date(Date.now() + 3600_000).toISOString(), insecure_transport: true,
  }, dir);
  return dir;
}


/** Poll-loop backoff sleeps, excluding framework noise: the 60s heartbeat/
 *  capabilities timers and attestOnce's hard-coded exactly-5000ms probe-race
 *  timer (recorded at call time even though it never wins the race). Poll
 *  backoffs are 1-2-4-8s+jitter or retry-after based and never exactly 5000. */
const pollSleeps = (events: Array<{ type: string; ms?: number }>) =>
  events.filter(e => e.type === "sleep" && (e.ms ?? 0) < 60_000 && e.ms !== 5000).map(e => e.ms!);

function sleepRecorder(events: Array<{ type: string; ms?: number }>) {
  return async (ms: number) => { events.push({ type: "sleep", ms }); };
}

async function runUntil(dir: string, events: any[], until: () => boolean, extra: Partial<Parameters<typeof runNode>[0]> = {}) {
  const shutdown = new AbortController();
  const running = runNode({
    dir, signal: shutdown.signal, heartbeatMs: 60_000, capabilitiesMs: 60_000,
    sleep: sleepRecorder(events) as any,
    // These cases assert the cadence of one polling slot. Pin one slot so
    // host-profile capacity on large test machines cannot activate sibling
    // slots and interleave their own backoff timers.
    config: { workspaces: {}, concurrency: 1 },
    probe: () => ({ protocol_version: 1, harnesses: [] }),
    ...extra,
  });
  const deadline = Date.now() + 10_000;
  while (!until() && Date.now() < deadline) await new Promise(r => setTimeout(r, 15));
  shutdown.abort();
  await running.catch(() => undefined);
}

it("500 JSON poll responses trigger exponential backoff, not a tight loop, and telemetry records outcome=error", async () => {
  const events: Array<{ type: string; ms?: number }> = [];
  const plane = await stubPlane(() => ({ status: 500, body: { error: "node request failed" } }), events);
  const url = `http://127.0.0.1:${(plane.server.address() as any).port}`;
  const dir = nodeDir(url);

  await runUntil(dir, events, () => events.filter(e => e.type === "poll").length >= 4);

  const polls = events.filter(e => e.type === "poll").length;
  expect(polls).toBeGreaterThanOrEqual(4);
  // Backoff sleeps between error polls: nodeAuthBackoffMs(1)=1000+jitter≤200,
  // then 2000+≤400, 4000+≤800 — strictly growing minimums, never a zero-gap loop.
  const backoffSleeps = pollSleeps(events);
  expect(backoffSleeps.length).toBeGreaterThanOrEqual(3);
  expect(backoffSleeps[0]).toBeGreaterThanOrEqual(1000);
  expect(backoffSleeps[0]).toBeLessThan(2000);
  expect(backoffSleeps[1]).toBeGreaterThanOrEqual(2000);
  expect(backoffSleeps[2]).toBeGreaterThanOrEqual(4000);

  // Telemetry: error responses are outcome=error, never counted as empty.
  const telFile = join(dir, "telemetry.jsonl");
  expect(existsSync(telFile)).toBe(true);
  const lines = readFileSync(telFile, "utf8").trim().split("\n").map(l => JSON.parse(l));
  const pollEvents = lines.filter(l => l.event === "node.poll" || l.name === "node.poll");
  expect(pollEvents.length).toBeGreaterThan(0);
  expect(pollEvents.every(e => (e.attrs?.outcome ?? e.outcome) === "error")).toBe(true);
  expect(pollEvents.some(e => (e.attrs?.status ?? e.status) === 500)).toBe(true);
});

it("negative: held empty 204 re-polls immediately with no backoff delay", async () => {
  const events: Array<{ type: string; ms?: number }> = [];
  const plane = await stubPlane(() => ({ status: 204 }), events);
  const url = `http://127.0.0.1:${(plane.server.address() as any).port}`;
  const dir = nodeDir(url);

  await runUntil(dir, events, () => events.filter(e => e.type === "poll").length >= 30);

  // Many polls happened — the empty path is not delayed — and NOT ONE
  // sub-minute sleep was inserted by the poll loop (the only sleeps are the
  // 60s heartbeat/capabilities timers, which never elapse in this test).
  expect(events.filter(e => e.type === "poll").length).toBeGreaterThanOrEqual(30);
  const shortSleeps = pollSleeps(events);
  expect(shortSleeps).toHaveLength(0);
});

it("429 with retry-after: 3 and an empty body waits about 3 seconds", async () => {
  const events: Array<{ type: string; ms?: number }> = [];
  const plane = await stubPlane(() => ({ status: 429, headers: { "retry-after": "3" } }), events);
  const url = `http://127.0.0.1:${(plane.server.address() as any).port}`;
  const dir = nodeDir(url);

  await runUntil(dir, events, () => pollSleeps(events).filter(ms => ms >= 3000).length >= 2);

  const waits = pollSleeps(events);
  expect(waits.length).toBeGreaterThanOrEqual(2);
  for (const w of waits) {
    expect(w).toBeGreaterThanOrEqual(3000);
    expect(w).toBeLessThan(4200); // 3s + ≤20% jitter (capped 1s)
  }
});

it("mixed failure then recovery: a healthy poll resets the backoff", async () => {
  const events: Array<{ type: string; ms?: number }> = [];
  const plane = await stubPlane((count) => count <= 2 ? { status: 500, body: { error: "stall" } } : { status: 204 }, events);
  const url = `http://127.0.0.1:${(plane.server.address() as any).port}`;
  const dir = nodeDir(url);

  // After recovery the loop free-runs on instant 204s; just observe the first phase.
  await runUntil(dir, events, () => events.filter(e => e.type === "poll").length >= 10);

  const firstWaits = pollSleeps(events);
  // exactly the two error backoffs (1s, 2s) — once 204s arrive, no further delays
  expect(firstWaits.length).toBe(2);
  expect(firstWaits[0]).toBeGreaterThanOrEqual(1000);
  expect(firstWaits[1]).toBeGreaterThanOrEqual(2000);
});
