/** Separate worker MCP surface, scoped by task type (gh-154). Every invocation rechecks the durable lease. */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { IStore } from './istore.js';
import { DOR_PATCH_FIELDS, type WorkerScope } from './worker-scope.js';
import { reportAcceptance } from './acceptance.js';
import { acceptanceSpecSchema } from './lifecycle.js';

export function createWorkerServer(store: IStore, token: string, workerScope: WorkerScope = 'task') {
  const server = new McpServer({ name: 'underwright-worker', version: '1.0.0' });
  const scope = { task_id: z.string().optional(), agent_id: z.string().optional() };
  const register = (name: string, schema: Record<string, z.ZodType>) => {
    server.tool(name, schema, async args => {
      const result = await store.workerTool(token, name, args);
      return { content: [{ type: 'text' as const, text: JSON.stringify(result) }], ...(result?.error ? { isError: true } : {}) };
    });
  };
  for (const name of ['board', 'get_task', 'get_evidence', 'list_artifacts', 'claim_task', 'renew_lease', 'release_task', 'complete_task']) register(name, scope);
  register('post_artifact', { ...scope, kind: z.enum(['spec', 'design', 'handoff', 'note', 'review', 'blocked', 'related_issue']), title: z.string().max(512).optional(), content: z.string().max(64000) });
  // gh-58: kind=acceptance runs the task's declared validators server-side;
  // the lease-checked worker read supplies the spec and the internal
  // __record_acceptance call (never a registered tool) writes the verdict.
  const evidenceSchema = { ...scope, kind: z.enum(['test_run', 'ci_check', 'review', 'coverage', 'deploy', 'contract_test', 'security_scan', 'smoke_test', 'mutation', 'acceptance']), command: z.string().max(8192).optional(), exit_code: z.number().int().optional(), output: z.string().max(64000).optional(), ac_ids: z.array(z.string()).max(128).optional(), head_sha: z.string().regex(/^[0-9a-f]{7,40}$/i).optional() };
  server.tool('report_evidence', evidenceSchema, async args => {
    const result = args.kind === 'acceptance'
      ? await reportAcceptance({
          getTask: async (id: string) => {
            const own = await store.workerTool(token, 'get_task', {});
            if (!id || own?.error || id === own?.id) return own;
            return store.getTask(id); // board-state checks read other tasks server-side
          },
          recordAcceptance: (_taskId, _agentId, results) => store.workerTool(token, '__record_acceptance', { results }),
        }, { task_id: '', agent_id: '', ac_ids: args.ac_ids })
      : await store.workerTool(token, 'report_evidence', args);
    return { content: [{ type: 'text' as const, text: JSON.stringify(result) }], ...(result?.error ? { isError: true } : {}) };
  });
  register('file_related_issue', {
    title: z.string().max(512), description: z.string().max(64000).optional(),
    ac_ids: z.array(z.string()).min(1).max(128), acceptance: acceptanceSpecSchema.optional(),
    spec_ref: z.string().optional(), blocked_by: z.array(z.string()).max(64).optional(),
    type: z.enum(['feature', 'bug', 'deploy', 'architecture', 'docs', 'tdd', 'triage', 'review']).optional(),
    severity: z.enum(['low', 'normal', 'high', 'critical']).optional(), estimate: z.enum(['S', 'M', 'L']).optional(),
    note: z.string().max(8000).optional(),
  });
  // gh-154: groom/triage tasks read board-wide and set DoR fields on their
  // subject tasks (the tasks they block). Every call re-checks scope in the store.
  if (workerScope === 'groom') {
    register('list_tasks', { status: z.enum(['open', 'claimed', 'in_review', 'done', 'blocked']).optional() });
    register('update_task', {
      task_id: z.string().describe(`subject task id (one this task blocks); only ${DOR_PATCH_FIELDS.join(', ')} may change`),
      agent_id: z.string().optional(),
      type: z.enum(['feature', 'bug', 'deploy', 'architecture', 'docs', 'tdd', 'triage', 'review']).optional(),
      severity: z.enum(['low', 'normal', 'high', 'critical']).optional(),
      estimate: z.enum(['S', 'M', 'L']).optional(),
      ac_ids: z.array(z.string()).max(128).optional(),
      description: z.string().max(64000).optional(),
    });
  }
  // gh-558 reuse library: workers search, fetch, and propose helpers. A
  // worker registration is always a `candidate` attributed to its job.
  register('search_context', { query: z.string(), kinds: z.array(z.enum(['helper', 'artifact', 'evidence', 'symbol'])).optional() });
  register('get_helper', { id: z.string().optional(), path: z.string().optional(), symbol: z.string().optional() });
  register('register_helper', { agent_id: z.string().optional(), path: z.string(), symbol: z.string().optional(), kind: z.enum(['util', 'pattern', 'config', 'fixture']), summary: z.string(), content: z.string().max(65536).optional(), usage: z.string().max(8000).optional() });
  register('record_progress', { ...scope, status: z.enum(['started', 'progress', 'blocked', 'done', 'cancelled']), summary: z.string().min(1).max(500), details: z.string().max(20000).optional(), operation_id: z.string().max(64).optional() });
  return server;
}
