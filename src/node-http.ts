import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import type { IStore } from './istore.js';
import { nodeEnrollmentSchema, nodePollSchema, nodeRenewSchema, nodeFinishSchema, nodeHeartbeatSchema, nodeCapabilitiesSchema } from './node-protocol.js';

function nodeBearer(req: IncomingMessage) {
  return req.headers.authorization?.match(/^Bearer (uw_node_[a-f0-9]{64})$/)?.[1];
}

function headerValue(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] : value;
}

/** gh-272: store failures that are safe to retry — Postgres deadlock/
 *  serialization/lock/shutdown/connection SQLSTATEs, postgres.js connection
 *  errors, and SQLite busy/locked. Anything else is a real failure (500). */
const TRANSIENT_STORE_CODES = /^(40P01|40001|55P03|57P0[0-9]|08[0-9A-Z]{3}|53300|CONNECTION_\w+|SQLITE_BUSY|SQLITE_BUSY_TIMEOUT|SQLITE_LOCKED)$/;
export function isTransientStoreError(error: unknown) {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && TRANSIENT_STORE_CODES.test(code);
}
/** Names the failure for logs without leaking SQL text, params or credentials. */
export function storeErrorDiagnostic(error: unknown) {
  const name = error instanceof Error ? error.name : typeof error;
  const code = (error as { code?: unknown } | null)?.code;
  return `${name} code=${typeof code === 'string' ? code : 'none'}`.slice(0, 160);
}

function nodeAuthContext(req: IncomingMessage) {
  const userAgent = headerValue(req.headers['user-agent']);
  const presentedNodeId = headerValue(req.headers['x-underwright-node-id']);
  const presentedBuildTime = headerValue(req.headers['x-underwright-node-build']);
  return {
    ...(req.socket.remoteAddress ? { remote_addr: req.socket.remoteAddress } : {}),
    ...(userAgent ? { user_agent: userAgent } : {}),
    ...(presentedNodeId ? { presented_node_id: presentedNodeId.slice(0, 128) } : {}),
    ...(presentedBuildTime ? { presented_build_time: presentedBuildTime.slice(0, 64) } : {}),
  };
}

/** Only parsing/auth here: durable limits and state transitions belong to IStore. */
export async function handleNodeHttp(store: IStore, req: IncomingMessage, res: ServerResponse, adminConfigured: boolean) {
  const reply = (status: number, value?: unknown) => {
    if (res.destroyed || res.headersSent) return;
    if (status >= 400) {
      const msg = value && typeof value === 'object' && 'error' in value ? String((value as { error: unknown }).error) : '';
      console.warn(`[underwright] node request rejected: ${req.method} ${req.url} -> ${status} ${msg}`.slice(0, 200));
    }
    const headers: Record<string, string> = { 'content-type': 'application/json', 'cache-control': 'no-store' };
    const retryAfter = value && typeof value === 'object' && 'retry_after' in value ? Number((value as { retry_after?: unknown }).retry_after) : 0;
    if (retryAfter > 0) headers['retry-after'] = String(Math.max(1, Math.ceil(retryAfter)));
    else if (status === 429) headers['retry-after'] = '3';
    if (value === undefined) { res.writeHead(status, headers).end(); return; }
    res.writeHead(status, headers).end(JSON.stringify(value));
  };
  if (!adminConfigured) { reply(503, { error: 'Configure UNDERWRIGHT_TOKEN before enrolling nodes or approving enrollment' }); return; }
  const allowPut = req.url === '/nodes/v1/capabilities' && req.method === 'PUT';
  if (!allowPut && req.method !== 'POST') { reply(405, { error: 'POST required' }); return; }
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) { reply(415, { error: 'JSON required' }); return; }
  const jobRoute = /^\/nodes\/v1\/jobs\//.test(req.url ?? '');
  const limit = jobRoute ? 400000 : 8192;
  const timeout = setTimeout(() => { reply(408, { error: 'request timeout' }); req.destroy(); }, 10000);
  const abort = new AbortController();
  const onClose = () => { if (!res.headersSent && !res.writableEnded) abort.abort(); };
  res.once('close', onClose);
  try {
    let size = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      const buf = Buffer.from(chunk); size += buf.length;
      if (size > limit) { reply(413, { error: 'body too large' }); return; }
      chunks.push(buf);
    }
    clearTimeout(timeout);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    let result: any;
    if (req.url === '/nodes/v1/enrollments') {
      result = await store.createNodeEnrollment(nodeEnrollmentSchema.parse(body));
    } else if (/^\/nodes\/v1\/enrollments\/enroll-[a-f0-9-]{36}\/exchange$/.test(req.url ?? '')) {
      const a = z.object({ device_secret: z.string().regex(/^[a-f0-9]{64}$/) }).strict().parse(body);
      result = await store.exchangeNodeEnrollment(req.url!.split('/')[4], a.device_secret);
    } else if (req.url === '/nodes/v1/session') {
      z.object({ version: z.literal(1) }).strict().parse(body);
      const token = nodeBearer(req);
      result = token ? await store.startNodeSession(token, nodeAuthContext(req)) : { error: 'unauthorized', status_code: 401 };
    } else if (req.url === '/nodes/v1/credential/rotate') {
      z.object({ version: z.literal(1) }).strict().parse(body);
      const token = nodeBearer(req);
      result = token ? await store.rotateNodeCredential(token, nodeAuthContext(req)) : { error: 'unauthorized', status_code: 401 };
    } else if (req.url === '/nodes/v1/heartbeat') {
      const a = nodeHeartbeatSchema.parse(body);
      const token = nodeBearer(req);
      result = token ? await store.nodeHeartbeat(token, a.session_id, a) : { error: 'unauthorized', status_code: 401 };
    } else if (req.url === '/nodes/v1/capabilities') {
      const a = nodeCapabilitiesSchema.parse(body);
      const token = nodeBearer(req);
      result = token ? await store.putNodeCapabilities(token, a.session_id, a.version, a.inventory) : { error: 'unauthorized', status_code: 401 };
    } else if (req.url === '/nodes/v1/poll') {
      const a = nodePollSchema.parse(body);
      const token = nodeBearer(req);
      result = token ? await store.pollNodeJob(token, a.session_id, a.wait_seconds, abort.signal, a.held_job_ids) : { error: 'unauthorized', status_code: 401 };
    } else if (/^\/nodes\/v1\/jobs\/job-[a-f0-9]{8}\/(renew|finish|worker)$/.test(req.url ?? '')) {
      const jobId = req.url!.split('/')[4];
      const action = req.url!.split('/')[5];
      const token = nodeBearer(req);
      if (!token) { reply(401, { error: 'unauthorized' }); return; }
      if (action === 'renew') {
        const a = nodeRenewSchema.parse(body);
        result = await store.renewNodeJob(token, a.session_id, jobId, a.lease_token, a.result);
      } else if (action === 'worker') {
        const a = nodeRenewSchema.parse(body);
        result = await store.issueNodeWorker(token, a.session_id, jobId, a.lease_token);
      } else {
        const a = nodeFinishSchema.parse(body);
        result = await store.finishNodeJob(token, a.session_id, jobId, a.lease_token, a.status, a.result, a.result_metadata);
      }
    } else { reply(404, { error: 'unknown node endpoint' }); return; }
    if (result?.empty || result?.status_code === 204) { reply(204); return; }
    reply(result.error ? result.status_code ?? 400 : 200, result);
  } catch (error) {
    // gh-651: a fenced write (HA standby catching node traffic) used to come
    // back as a bare 500 — the daemon counted it as generic server trouble
    // and kept polling a plane that could never serve it. Answer 503 with a
    // resolvable leader_url so clients fail over instead of pinning.
    const emsg = error instanceof Error ? error.message : String(error);
    if (/\bfenced\b|not the leader|not an HA member/i.test(emsg)) {
      let leader_url: string | undefined;
      try { leader_url = await (store as IStore & { leaderHint?: () => Promise<string | undefined> }).leaderHint?.(); }
      catch { leader_url = undefined; }
      reply(503, { error: 'not leader', retry_after: 3, ...(leader_url ? { leader_url } : {}) });
      return;
    }
    // Never echo schema inputs, JSON bodies, credentials or internal SQL errors.
    if (error instanceof z.ZodError) {
      console.warn(`[underwright] node request schema rejection: ${req.method} ${req.url}`,
        error.issues.map(i => `${i.path.join('.')}: ${i.code} ${i.message}`.slice(0, 160)).slice(0, 8));
    }
    if (error instanceof z.ZodError || error instanceof SyntaxError) { reply(400, { error: 'node request failed' }); return; }
    // gh-272: the bare 500 made every store fault indistinguishable. Log the
    // route + error class + SQLSTATE so a postmortem names the cause, and map
    // transient store failures to 503 so daemons back off rather than treat a
    // momentary fault as a dead board.
    console.warn(`[underwright] node request store error: ${req.method} ${req.url} ${storeErrorDiagnostic(error)}`.slice(0, 240));
    if (isTransientStoreError(error)) { reply(503, { error: 'node store temporarily unavailable', retry_after: 3 }); return; }
    reply(500, { error: 'node request failed' });
  } finally {
    clearTimeout(timeout);
    res.off('close', onClose);
  }
}
