/** gh-266 — stateless leader-aware proxy. Clients that cannot speak
 *  HaClient (human MCP configs, the dashboard, inbound webhooks) dial one
 *  stable address; the proxy probes each member's /ha/readiness and streams
 *  every request to whichever member currently holds the lease. No store, no
 *  credentials, no auth of its own — the upstream still authorizes. */
import { createServer, request as httpRequest, type Server } from "node:http";
import { request as httpsRequest } from "node:https";

export interface ProxyUpstream {
  /** Stable label used in /ha/state (e.g. "alandennis", "yoga"). */
  id: string;
  /** Base URL of one HA member, e.g. "http://100.100.250.70:8741". */
  url: string;
}

export interface ProxyOptions {
  /** bind address, "host:port". */
  listen: string;
  upstreams: ProxyUpstream[];
  /** Readiness probe cadence (default 3s). */
  probeMs?: number;
  /** Per-probe timeout (default 2s). */
  probeTimeoutMs?: number;
  /** Fetch seam for tests. */
  fetchImpl?: typeof fetch;
  log?: (message: string) => void;
}

export type UpstreamState = "leader" | "standby" | "unreachable" | "unknown";

export interface UpstreamHealth {
  id: string;
  url: string;
  state: UpstreamState;
  checked_at: string | null;
  detail?: string;
}

export interface ProxyState {
  leader: string | null;
  leader_id: string | null;
  leader_url: string | null;
  last_switch: string | null;
  upstreams: UpstreamHealth[];
}

interface ProbeResult {
  url: string;
  state: UpstreamState;
  leader_url: string | null;
  /** Election generation the member reports; higher wins if two claim ready. */
  generation: number | null;
  detail?: string;
}

interface Target {
  id: string;
  url: string;
}

/** Headers RFC 7230 forbids forwarding end-to-end. `host` is rewritten to the
 *  upstream; `x-forwarded-for` is appended. */
const HOP_BY_HOP = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade", "host",
]);

const baseUrl = (value: string) => value.replace(/\/+$/, "");

function forwardedFor(req: { headers: Record<string, string | string[] | undefined>; socket?: { remoteAddress?: string } }): string {
  const prior = req.headers["x-forwarded-for"];
  const existing = Array.isArray(prior) ? prior.join(", ") : prior;
  const remote = req.socket?.remoteAddress ?? "";
  return existing ? `${existing}, ${remote}` : remote;
}

export function startProxy(options: ProxyOptions) {
  const probeMs = options.probeMs ?? 3_000;
  const probeTimeoutMs = options.probeTimeoutMs ?? 2_000;
  const impl = options.fetchImpl ?? fetch;
  const log = options.log ?? ((message: string) => console.error(`[underwright-proxy] ${message}`));
  const configured: Target[] = options.upstreams.map(u => ({ id: u.id, url: baseUrl(u.url) }));
  if (!configured.length) throw new Error("proxy requires at least one --upstream id=URL");
  // Members advertised by a standby's readiness body are probed too, so a
  // leader_url hint that goes stale is disproven instead of trusted forever.
  const targets: Target[] = [...configured];
  const health = new Map<string, UpstreamHealth>(configured.map(u => [u.url, { id: u.id, url: u.url, state: "unknown", checked_at: null }]));
  let leaderUrl: string | null = null;
  let lastSwitch: string | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let probing: Promise<void> | null = null;
  let closed = false;

  const learn = (url: string) => {
    const clean = baseUrl(url);
    if (targets.some(t => t.url === clean) || targets.length >= 8) return;
    targets.push({ id: clean, url: clean });
    health.set(clean, { id: clean, url: clean, state: "unknown", checked_at: null });
  };

  async function probeOne(target: Target): Promise<ProbeResult> {
    const checked_at = new Date().toISOString();
    try {
      const res = await impl(`${target.url}/ha/readiness`, {
        signal: AbortSignal.timeout(probeTimeoutMs),
        redirect: "error",
        headers: { accept: "application/json" },
      });
      const body = await res.json().catch(() => ({})) as { ready?: boolean; leader_url?: string | null; members?: string[]; generation?: number };
      for (const member of body.members ?? []) { try { learn(member); } catch { /* bad member entry */ } }
      if (body.leader_url) learn(body.leader_url);
      // A ready answer is the readiness contract (200 + ready:true). A plain
      // 200 from something else on the port is not a leader.
      const state: UpstreamState = res.status === 200 && body.ready === true ? "leader" : "standby";
      const generation = typeof body.generation === "number" ? body.generation : null;
      return { url: target.url, state, leader_url: body.leader_url ?? null, generation, detail: `http ${res.status}` };
    } catch (error) {
      return { url: target.url, state: "unreachable", leader_url: null, generation: null, detail: error instanceof Error ? error.message : String(error) };
    } finally {
      const prior = health.get(target.url);
      if (prior) prior.checked_at = checked_at;
    }
  }

  async function probeCycle(): Promise<void> {
    const results = await Promise.all(targets.map(probeOne));
    const now = new Date().toISOString();
    for (const r of results) {
      const row = health.get(r.url);
      if (row) { row.state = r.state; row.checked_at = now; row.detail = r.detail; }
    }
    // During a takeover the ex-leader can still answer ready until its next
    // heartbeat, so two upstreams may claim leadership. The lease generation
    // is shared state: the highest one is the current holder.
    const leaders = results.filter(r => r.state === "leader");
    const ready = leaders.length
      ? leaders.reduce((best, r) => ((r.generation ?? -1) > (best.generation ?? -1) ? r : best))
      : undefined;
    const hint = results.find(r => r.leader_url)?.leader_url ?? null;
    let next: string | null;
    if (ready) {
      next = ready.url;
    } else if (!leaderUrl && hint) {
      // Cold start: trust the members' advertised leader until we can probe it.
      next = baseUrl(hint);
    } else {
      // Only a standby's own answer disproves the routed leader; an
      // unreachable probe is transient and must not flap traffic.
      const disproven = results.some(r => r.url === leaderUrl && r.state === "standby");
      next = disproven ? (hint ? baseUrl(hint) : null) : leaderUrl;
    }
    if (next !== leaderUrl) {
      leaderUrl = next;
      lastSwitch = now;
      log(`leader → ${leaderUrl ?? "<none>"}`);
    }
  }

  function probeOnce(): Promise<void> {
    if (!probing) probing = probeCycle().finally(() => { probing = null; });
    return probing;
  }

  function state(): ProxyState {
    const rows = targets.map(t => health.get(t.url) ?? { id: t.id, url: t.url, state: "unknown" as const, checked_at: null });
    const leader = rows.find(r => r.url === leaderUrl) ?? null;
    return {
      leader: leaderUrl,
      leader_id: leader?.id ?? null,
      leader_url: leaderUrl,
      last_switch: lastSwitch,
      upstreams: rows,
    };
  }

  function noLeader(res: import("node:http").ServerResponse) {
    res.writeHead(503, {
      "content-type": "application/json", "cache-control": "no-store", "retry-after": "3",
      ...(leaderUrl ? { "x-underwright-leader": leaderUrl } : {}),
    }).end(JSON.stringify({ error: "no leader", retry_after: 3, last_known_leader: leaderUrl, ...state() }));
  }

  function forward(url: string, req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) {
    let target: URL;
    try { target = new URL(url); } catch { noLeader(res); return; }
    const send = target.protocol === "https:" ? httpsRequest : httpRequest;
    const headers: Record<string, string | string[]> = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (value === undefined || HOP_BY_HOP.has(name)) continue;
      headers[name] = value;
    }
    headers["host"] = target.host;
    headers["x-forwarded-for"] = forwardedFor(req);
    const upstream = send({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || (target.protocol === "https:" ? 443 : 80),
      method: req.method,
      path: target.pathname + target.search,
      headers,
    }, upstreamRes => {
      const out: Record<string, string | string[]> = {};
      for (const [name, value] of Object.entries(upstreamRes.headers)) {
        if (value !== undefined && !HOP_BY_HOP.has(name)) out[name] = value;
      }
      res.writeHead(upstreamRes.statusCode ?? 502, out);
      upstreamRes.pipe(res);
    });
    upstream.on("error", error => {
      log(`forward to ${target.origin} failed: ${error.message}`);
      if (!res.headersSent) {
        res.writeHead(503, { "content-type": "application/json", "retry-after": "3" })
          .end(JSON.stringify({ error: "upstream unreachable", retry_after: 3, leader_url: leaderUrl }));
      } else {
        res.destroy(error);
      }
    });
    // Client vanished mid-request; stop the upstream call too.
    res.on("close", () => { if (!res.writableEnded) upstream.destroy(); });
    req.pipe(upstream);
  }

  const server: Server = createServer((req, res) => {
    if (req.url === "/ha/state" || req.url?.startsWith("/ha/state?")) {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(state()));
      return;
    }
    if (!leaderUrl) { noLeader(res); return; }
    let path = req.url ?? "/";
    if (!path.startsWith("/")) path = "/" + path;
    forward(leaderUrl + path, req, res);
  });

  async function listen(): Promise<Server> {
    const [host, port] = options.listen.split(":");
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(Number(port), host, () => { server.off("error", reject); resolve(); });
    });
    await probeOnce();
    timer = setInterval(() => { if (!closed) void probeOnce(); }, probeMs);
    timer.unref?.();
    const bound = server.address();
    log(`listening on ${options.listen}${typeof bound === "object" && bound ? ` (:${bound.port})` : ""}; members ${configured.map(u => `${u.id}=${u.url}`).join(", ")}`);
    return server;
  }

  async function close(): Promise<void> {
    closed = true;
    if (timer) clearInterval(timer);
    if (probing) await probing.catch(() => undefined);
    const drained = new Promise<void>(resolve => server.close(() => resolve()));
    // Node polls and SSE streams stay open; don't make SIGTERM wait them out.
    server.closeAllConnections();
    await drained;
  }

  return { server, state, probeOnce, listen, close };
}
