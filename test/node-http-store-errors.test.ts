import { expect, it } from 'vitest';
import { z } from 'zod';
import { handleNodeHttp, isTransientStoreError, storeErrorDiagnostic } from '../src/node-http.js';

/** Minimal IncomingMessage/ServerResponse fakes: handleNodeHttp only needs
 *  headers+method+url+async body on req and writeHead/end/close hooks on res. */
function fakeReq(url: string, body: unknown, token?: string) {
  const payload = Buffer.from(JSON.stringify(body));
  const req: any = {
    method: 'POST', url,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    socket: { remoteAddress: '127.0.0.1' },
    async *[Symbol.asyncIterator]() { yield payload; },
    destroy() {},
  };
  return req;
}
function fakeRes() {
  const res: any = {
    destroyed: false, headersSent: false, writableEnded: false,
    status: 0, headers: {} as Record<string, string>, body: '',
    writeHead(status: number, headers: Record<string, string>) { res.status = status; Object.assign(res.headers, headers); res.headersSent = true; return res; },
    end(data?: string) { if (data) res.body += data; res.writableEnded = true; return res; },
    once() { return res; }, off() { return res; }, on() { return res; },
  };
  return res;
}
const token = 'uw_node_' + '0'.repeat(64);
const call = async (store: any) => { const res = fakeRes(); await handleNodeHttp(store, fakeReq('/nodes/v1/session', { version: 1 }, token), res, true); return res; };

it('maps transient store failures to 503 + retry-after and logs a diagnostic', async () => {
  const warnings: string[] = [];
  const warn = console.warn; console.warn = (...a: unknown[]) => warnings.push(a.join(' '));
  try {
    for (const code of ['40P01', '40001', '55P03', '57P01', '08006', 'CONNECTION_CLOSED', 'SQLITE_BUSY']) {
      const res = await call({ startNodeSession: async () => { throw Object.assign(new Error('x'), { code }) } });
      expect(res.status, code).toBe(503);
      expect(JSON.parse(res.body).retry_after).toBeGreaterThan(0);
    }
  } finally { console.warn = warn; }
  expect(warnings.some(w => w.includes('node request store error') && w.includes('code=40P01'))).toBe(true);
  expect(warnings.every(w => !w.includes('SELECT'))).toBe(true);
});

it('keeps non-transient store failures at generic 500 without leaking internals', async () => {
  const res = await call({ startNodeSession: async () => { throw Object.assign(new Error('relation "nodes" does not exist'), { code: '42P01' }) } });
  expect(res.status).toBe(500);
  expect(res.body).toBe('{"error":"node request failed"}');
  expect(res.body).not.toContain('42P01');
  expect(res.body).not.toContain('nodes');
});

it('leaves schema and syntax rejections at 400', async () => {
  const res = await call({ startNodeSession: async () => { throw new z.ZodError([]) } });
  expect(res.status).toBe(400);
});

it('passes healthy store results through unchanged', async () => {
  const res = await call({ startNodeSession: async () => ({ node_id: 'n', session_id: 's', expires_at: 'e', policy: {} }) });
  expect(res.status).toBe(200);
  expect(JSON.parse(res.body).session_id).toBe('s');
});

it('classifies codes by regex not by error class', () => {
  expect(isTransientStoreError(Object.assign(new Error(), { code: '40P01' }))).toBe(true);
  expect(isTransientStoreError(new Error('40P01'))).toBe(false);
  expect(isTransientStoreError(null)).toBe(false);
  expect(storeErrorDiagnostic(Object.assign(new Error('x'), { code: '55P03' }))).toBe('Error code=55P03');
  expect(storeErrorDiagnostic('boom')).toBe('string code=none');
});
