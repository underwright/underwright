// gh-295: HTTP transport compatibility matrix for mainstream MCP clients.
// The stateless endpoint serves plain JSON-RPC over POST /mcp only — no
// sessions, no standalone SSE stream, no legacy SSE transport. Each test is
// one matrix row: the real MCP SDK client (claude code / cursor / uw-runner),
// a replay of Devin CLI's recorded wire profile (server/discover probe →
// negotiated protocol version → tools/call), a JSON-only client, and the loud
// refusals for transports this endpoint does not serve.
import { afterEach, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { serveHttp } from '../src/server.js';

const TOKEN = 'compat-token';
const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const f of cleanups.splice(0).reverse()) await f(); });

async function server() {
  const dir = mkdtempSync(join(tmpdir(), 'uw-mcp-compat-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const http = await serveHttp(join(dir, 'db'), '127.0.0.1', 0, TOKEN);
  cleanups.push(() => new Promise<void>(resolve => { http.close(() => resolve()); http.closeAllConnections(); }));
  const base = `http://127.0.0.1:${(http.address() as any).port}`;
  const post = (body: unknown, headers: Record<string, string> = {}) => fetch(base + '/mcp', {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify(body),
  });
  return { base, url: base + '/mcp', post };
}

it('serves the MCP SDK client profile (claude code, cursor, uw-runner)', async () => {
  const { url } = await server();
  const client = new Client({ name: 'compat-sdk', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: `Bearer ${TOKEN}` } } }));
  cleanups.push(() => client.close());
  const tools = await client.listTools();
  expect(tools.tools.map(t => t.name)).toContain('board');
  const result = await client.callTool({ name: 'board', arguments: {} });
  expect(JSON.stringify(result)).toContain('tasks');
});

it('serves Devin CLI wire profile: discover probe tolerated, negotiated version, tools/call', async () => {
  const { post } = await server();
  // Devin (rmcp) probes protocol 2026-07-28 via server/discover — unsupported,
  // so the endpoint refuses the version header loudly and the client negotiates.
  const discover = await post(
    { jsonrpc: '2.0', id: 0, method: 'server/discover', params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } } },
    { 'mcp-method': 'server/discover', 'mcp-protocol-version': '2026-07-28' },
  );
  expect(discover.status).toBe(400);
  expect(await discover.text()).toContain('Unsupported protocol version');
  const init = await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'rmcp', version: '3.2.0' } } });
  expect(init.status).toBe(200);
  expect(init.headers.get('content-type')).toBe('application/json');
  const negotiated = (await init.json() as any).result.protocolVersion;
  expect(negotiated).toBe('2025-11-25');
  const ack = await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, { 'mcp-protocol-version': negotiated });
  expect(ack.status).toBe(202);
  const list = await post({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, { 'mcp-protocol-version': negotiated });
  expect((await list.json() as any).result.tools.map((t: any) => t.name)).toContain('board');
  const call = await post({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'board', arguments: {} } }, { 'mcp-protocol-version': negotiated });
  expect(call.status).toBe(200);
  const callBody = await call.json() as any;
  expect(callBody.result.content[0].type).toBe('text');
  expect(callBody.result.content[0].text).toContain('"tasks"');
});

it('serves clients that only accept application/json', async () => {
  const { post } = await server();
  const init = await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'json-only', version: '1' } } }, { accept: 'application/json' });
  expect(init.status).toBe(200);
  const call = await post({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'board', arguments: {} } }, { accept: 'application/json' });
  expect(call.status).toBe(200);
  expect(call.headers.get('content-type')).toBe('application/json');
});

it('refuses unsupported transports loudly: GET SSE and DELETE get 405, never a hanging stream', async () => {
  const { base, url } = await server();
  for (const method of ['GET', 'DELETE']) {
    const res = await fetch(url, { method, headers: { authorization: `Bearer ${TOKEN}`, accept: 'text/event-stream' } });
    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toBe('POST');
    expect(await res.text()).toContain('POST');
  }
  // /worker/mcp enforces scoped auth before transport semantics.
  expect((await fetch(base + '/worker/mcp', { headers: { accept: 'text/event-stream' } })).status).toBe(401);
});

it('keeps bearer auth on /mcp and leaves /health open', async () => {
  const { base, post } = await server();
  expect((await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, { authorization: '' })).status).toBe(401);
  const health = await fetch(base + '/health');
  expect(health.status).toBe(200);
  expect(await health.json()).toMatchObject({ ok: true });
});
