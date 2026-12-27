/** Separate worker MCP surface, scoped by task type (gh-154). Every invocation rechecks the durable lease. */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { IStore } from './istore.js';
import { withPgOperation } from './pg-ops.js';
import { DOR_PATCH_FIELDS, SELF_PATCH_FIELDS, type WorkerScope } from './worker-scope.js';

export function createWorkerServer(store: IStore, token: string, workerScope: WorkerScope = 'task') {
  const server = new McpServer({ name: 'underwright-worker', version: '1.0.0' });
  const scope = { task_id: z.string().optional(), agent_id: z.string().optional() };
  const register = (name: string, schema: Record<string, z.ZodType>) => {
    server.tool(name, schema, async args => {
      const result = await withPgOperation('worker-write', () => store.workerTool(token, name, args));
      return { content: [{ type: 'text' as const, text: JSON.stringify(result) }], ...(result?.error ? { isError: true } : {}) };
    });
  };
  for (const name of ['board', 'get_task', 'get_evidence', 'list_artifacts', 'claim_task', 'renew_lease', 'release_task', 'complete_task']) register(name, scope);
  register('post_artifact', { ...scope, kind: z.enum(['spec', 'design', 'handoff', 'note', 'review', 'blocked']), title: z.string().max(512).optional(), content: z.string().max(64000) });
  register('report_evidence', { ...scope, kind: z.enum(['test_run', 'ci_check', 'review', 'coverage', 'deploy', 'contract_test', 'security_scan', 'smoke_test', 'mutation']), command: z.string().max(8192).optional(), exit_code: z.number().int().optional(), output: z.string().max(64000).optional(), ac_ids: z.array(z.string()).max(128).optional(), head_sha: z.string().regex(/^[0-9a-f]{7,40}$/i).optional() });
  // gh-154: groom/triage tasks read board-wide and set DoR fields on their
  // subject tasks (the tasks they block). Every call re-checks scope in the store.
  if (workerScope === 'groom') register('list_tasks', { status: z.enum(['open', 'claimed', 'in_review', 'done', 'blocked']).optional() });
  // gh-637: every worker may patch its OWN task (blocked_by is additive,
  // estimate, ac_ids); groom workers may also set DoR fields on subjects.
  register('update_task', {
    task_id: z.string().optional().describe(workerScope === 'groom'
      ? `own task id (or omit) for ${SELF_PATCH_FIELDS.join(', ')}; or a subject task id (one this task blocks) for ${DOR_PATCH_FIELDS.join(', ')}`
      : `own task id (or omit); only ${SELF_PATCH_FIELDS.join(', ')} may change`),
    agent_id: z.string().optional(),
    blocked_by: z.array(z.string()).max(128).optional().describe('task ids blocking this one — ADDED to existing edges; the task reopens when they finish'),
    estimate: z.enum(['S', 'M', 'L']).optional(),
    ac_ids: z.array(z.string()).max(128).optional(),
    ...(workerScope === 'groom' ? {
      type: z.enum(['feature', 'bug', 'deploy', 'architecture', 'docs', 'tdd', 'triage', 'review']).optional(),
      severity: z.enum(['low', 'normal', 'high', 'critical']).optional(),
      description: z.string().max(64000).optional(),
    } : {}),
  });
  // gh-637: escalate to the human through the mailbox (always to "human",
  // from the worker's agent_id, tagged with its task). to/from are accepted
  // for prompt compatibility and ignored.
  register('send_message', { body: z.string().min(1).max(20000), to: z.string().optional(), from: z.string().optional() });
  // gh-558 reuse library: workers search, fetch, and propose helpers.
  // gh-729: reads are attributed to the worker's job; registrations land
  // `incomplete` until all quality fields are present.
  register('search_context', { query: z.string(), kinds: z.array(z.enum(['helper', 'artifact', 'evidence', 'symbol'])).optional() });
  register('get_helper', { id: z.string().optional(), path: z.string().optional(), symbol: z.string().optional() });
  register('register_helper', { agent_id: z.string().optional(), path: z.string(), symbol: z.string().optional(), kind: z.enum(['util', 'pattern', 'config', 'fixture']), summary: z.string(), content: z.string().max(65536).optional(), usage: z.string().max(8000).optional(), why: z.string().max(4000).optional(), tests: z.string().max(4000).optional(), test_evidence: z.string().max(4000).optional(), test_status: z.enum(['none', 'passing', 'failing']).optional() });
  register('record_progress', { ...scope, status: z.enum(['started', 'progress', 'blocked', 'done', 'cancelled']), summary: z.string().min(1).max(500), details: z.string().max(20000).optional(), operation_id: z.string().max(64).optional() });
  return server;
}
