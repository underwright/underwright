import { describe, expect, it } from 'vitest';
import { HaClient } from '../src/ha-client.js';

type Handler = (url: string, init: RequestInit) => Promise<Response>;

const client = (handler: Handler, origins = ['http://a', 'http://b'], extra: Record<string, unknown> = {}) =>
  new HaClient({ origins, token: 'tok', fetchImpl: handler as unknown as typeof fetch, ...extra });
const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

describe('HaClient', () => {
  it('returns the first real answer with status/retry_after shape', async () => {
    const c = client(async () => json(200, { ok: true }));
    expect(await c.call('/x', { v: 1 })).toMatchObject({ ok: true, status: 200, retry_after: 0 });
    expect(c.origin).toBe('http://a');
  });

  it('rotates to the next origin on transport failure and keeps the token', async () => {
    const seen: string[] = [];
    let auth = '';
    const c = client(async (u, init) => {
      seen.push(u);
      if (u.startsWith('http://a')) throw new Error('ECONNREFUSED');
      auth = String((init.headers as Record<string, string>).authorization);
      return json(200, { session_id: 's' });
    });
    const result = await c.call('/nodes/v1/session', { version: 1 });
    expect(result.session_id).toBe('s');
    expect(seen).toEqual(['http://a/nodes/v1/session', 'http://b/nodes/v1/session']);
    expect(auth).toBe('Bearer tok');
    expect(c.origin).toBe('http://b');
  });

  it('jumps to the advertised leader_url on a not-leader 503 and learns members', async () => {
    const c = client(async u =>
      u.startsWith('http://a')
        ? json(503, { error: 'not leader', leader_url: 'http://c', members: ['http://a', 'http://b', 'http://c'] })
        : json(200, { served_by: u }));
    const result = await c.call('/mcp', {});
    expect(result.served_by).toBe('http://c/mcp');
    expect(c.origin).toBe('http://c');
    expect(c.knownOrigins).toEqual(['http://a', 'http://b', 'http://c']);
  });

  it('rotates on standby 503 without a leader hint', async () => {
    const calls: string[] = [];
    const c = client(async u => {
      calls.push(u);
      return u.startsWith('http://a')
        ? json(503, { error: 'not leader', state: 'standby', leader_url: null, members: ['http://a', 'http://b'] })
        : json(200, { ready: true });
    });
    expect((await c.call('/ha/readiness', {})).ready).toBe(true);
    expect(calls.map(u => new URL(u).origin)).toEqual(['http://a', 'http://b']);
  });

  it('throws after exhausting attempts when every origin is dead', async () => {
    const c = client(async () => { throw new Error('ECONNREFUSED'); }, ['http://a', 'http://b'], { maxAttempts: 4 });
    await expect(c.call('/x', {})).rejects.toThrow('ECONNREFUSED');
  });

  it('stays on a 401/409 — those are real answers, not failover signals', async () => {
    const calls: string[] = [];
    const c = client(async u => { calls.push(u); return json(409, { error: 'session conflict' }); });
    expect((await c.call('/x', {})).status).toBe(409);
    expect(calls).toHaveLength(1);
  });

  it('reports 204 as empty', async () => {
    const c = client(async () => new Response(null, { status: 204 }));
    expect(await c.call('/x', {})).toMatchObject({ empty: true, status: 204 });
  });

  it('dedupes and normalizes origins', async () => {
    const c = client(async () => json(200, {}), ['http://a/', 'http://a', 'http://b/path']);
    expect(c.knownOrigins).toEqual(['http://a', 'http://b']);
  });
});
