import { describe, expect, it } from 'vitest';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { startProxy, type ProxyUpstream } from '../src/proxy.js';

interface Member {
  url: string;
  readiness: { ready: boolean; leader_url?: string | null; members?: string[]; generation?: number };
  close: () => Promise<void>;
}

async function listen(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise<void>(resolve => server.close(() => resolve())) };
}

async function member(overrides: Partial<Member['readiness']> = {}, echo = false): Promise<Member> {
  const self: Member = { url: '', readiness: { ready: true, ...overrides }, close: async () => {} };
  const server = await listen((req, res) => {
    if (req.url === '/ha/readiness') {
      res.writeHead(self.readiness.ready ? 200 : 503, { 'content-type': 'application/json' })
        .end(JSON.stringify({ ...self.readiness, instance: self.url }));
      return;
    }
    if (!echo) { res.writeHead(200).end('ok'); return; }
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(c as Buffer));
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json', 'x-upstream': self.url });
      res.end(JSON.stringify({
        method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString(),
      }));
    });
  });
  self.url = server.url;
  self.close = server.close;
  return self;
}

async function proxyFor(upstreams: Member[] | ProxyUpstream[]) {
  const opts = upstreams.map((u, i) => 'id' in u ? u : ({ id: `m${i}`, url: u.url }));
  const proxy = startProxy({ listen: '127.0.0.1:0', upstreams: opts, probeMs: 60_000, probeTimeoutMs: 1_000 });
  const server = await proxy.listen();
  const { port } = server.address() as AddressInfo;
  return { proxy, base: `http://127.0.0.1:${port}` };
}

describe('leader-aware proxy', () => {
  it('streams method, path, headers and body to the leader', async () => {
    const a = await member({}, true);
    const { proxy, base } = await proxyFor([a]);
    try {
      const res = await fetch(`${base}/mcp?x=1`, {
        method: 'POST', body: '{"hello":"world"}',
        headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
      });
      const body = await res.json();
      expect(res.status).toBe(200);
      expect(body.method).toBe('POST');
      expect(body.url).toBe('/mcp?x=1');
      expect(body.headers.authorization).toBe('Bearer t');
      expect(body.headers['x-forwarded-for']).toContain('127.0.0.1');
      expect(body.body).toBe('{"hello":"world"}');
    } finally { await proxy.close(); await a.close(); }
  });

  it('answers 503 with a retry hint when nobody holds the lease', async () => {
    const a = await member({ ready: false, leader_url: null });
    const { proxy, base } = await proxyFor([a]);
    try {
      const res = await fetch(`${base}/mcp`);
      expect(res.status).toBe(503);
      expect(res.headers.get('retry-after')).toBe('3');
      const body = await res.json();
      expect(body.error).toBe('no leader');
      expect(body.last_known_leader).toBeNull();
    } finally { await proxy.close(); await a.close(); }
  });

  it('follows a standby leader_url hint and learns the member', async () => {
    const leader = await member({});
    const standby = await member({ ready: false, leader_url: leader.url });
    const { proxy, base } = await proxyFor([standby]);
    try {
      const res = await fetch(`${base}/health`);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('ok');
      const state = await (await fetch(`${base}/ha/state`)).json();
      expect(state.leader_id).toBe(leader.url);
      expect(state.upstreams.some((u: { url: string }) => u.url === leader.url)).toBe(true);
    } finally { await proxy.close(); await leader.close(); await standby.close(); }
  });

  it('switches to the promoted member after a standby answers', async () => {
    const a = await member({});
    const b = await member({ ready: false });
    const { proxy, base } = await proxyFor([a, b]);
    try {
      await proxy.probeOnce();
      expect(proxy.state().leader).toBe(a.url);
      a.readiness = { ready: false, leader_url: b.url };
      b.readiness = { ready: true };
      await proxy.probeOnce();
      expect(proxy.state().leader).toBe(b.url);
      expect(proxy.state().last_switch).toBeTruthy();
    } finally { await proxy.close(); await a.close(); await b.close(); }
  });

  it('streams chunked responses without buffering the whole body', async () => {
    const server = await listen(async (req, res) => {
      if (req.url === '/ha/readiness') { res.writeHead(200).end(JSON.stringify({ ready: true })); return; }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: one\n\n');
      await new Promise(r => setTimeout(r, 100));
      res.end('data: two\n\n');
    });
    const { proxy, base } = await proxyFor([{ id: 'a', url: server.url }]);
    try {
      const res = await fetch(`${base}/events`);
      const reader = res.body!.getReader();
      const first = new TextDecoder().decode((await reader.read()).value);
      const second = new TextDecoder().decode((await reader.read()).value);
      expect(first).toContain('data: one');
      expect(second).toContain('data: two');
    } finally { await proxy.close(); await server.close(); }
  });

  it('keeps a long-poll open until the upstream answers', async () => {
    // The node poll holds 25 s; Node's default server.requestTimeout (300 s)
    // is the only bound here. A 3 s hold catches any accidental short timeout.
    const server = await listen(async (req, res) => {
      if (req.url === '/ha/readiness') { res.writeHead(200).end(JSON.stringify({ ready: true })); return; }
      await new Promise(r => setTimeout(r, 3000));
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
    });
    const { proxy, base } = await proxyFor([{ id: 'a', url: server.url }]);
    try {
      const started = Date.now();
      const res = await fetch(`${base}/nodes/v1/poll`, { method: 'POST', body: '{}' });
      expect(await res.json()).toEqual({ ok: true });
      expect(Date.now() - started).toBeGreaterThanOrEqual(2900);
    } finally { await proxy.close(); await server.close(); }
  }, 15000);

  it('forwards a large response body intact', async () => {
    const body = 'x'.repeat(3 * 1024 * 1024);
    const server = await listen((req, res) => {
      if (req.url === '/ha/readiness') { res.writeHead(200).end(JSON.stringify({ ready: true })); return; }
      res.writeHead(200, { 'content-type': 'application/json' }).end(body);
    });
    const { proxy, base } = await proxyFor([{ id: 'a', url: server.url }]);
    try {
      const res = await fetch(`${base}/mcp`, { method: 'POST', body: '{}' });
      expect((await res.text()).length).toBe(body.length);
    } finally { await proxy.close(); await server.close(); }
  }, 15000);

  it('prefers the highest election generation when two upstreams both claim ready', async () => {
    // During takeover the ex-leader still answers ready until its next
    // heartbeat; the promoted member reports the higher generation.
    const a = await member({ generation: 4 }, true);
    const b = await member({ generation: 5 }, true);
    const { proxy, base } = await proxyFor([a, b]);
    try {
      await proxy.probeOnce();
      expect(proxy.state().leader).toBe(b.url);
      const res = await fetch(`${base}/mcp`, { method: 'POST', body: '{}' });
      expect(res.headers.get('x-upstream')).toBe(b.url);
    } finally { await proxy.close(); await a.close(); await b.close(); }
  });

  it('ignores a 200 readiness that does not say ready', async () => {
    const server = await listen((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ state: 'standby' }));
    });
    const { proxy, base } = await proxyFor([{ id: 'a', url: server.url }]);
    try {
      const res = await fetch(`${base}/mcp`);
      expect(res.status).toBe(503);
      expect((await res.json()).error).toBe('no leader');
    } finally { await proxy.close(); await server.close(); }
  });

  it('reports upstream health on /ha/state', async () => {
    const a = await member({});
    const b = await member({ ready: false });
    const { proxy, base } = await proxyFor([a, b]);
    try {
      const state = await (await fetch(`${base}/ha/state`)).json();
      expect(state.leader).toBe(a.url);
      expect(state.upstreams.find((u: { id: string }) => u.id === 'm0').state).toBe('leader');
      expect(state.upstreams.find((u: { id: string }) => u.id === 'm1').state).toBe('standby');
    } finally { await proxy.close(); await a.close(); await b.close(); }
  });
});
