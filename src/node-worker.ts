/** Separate worker MCP surface, scoped by task type (gh-154). Every invocation rechecks the durable lease. */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { IStore } from './istore.js';
import { DOR_PATCH_FIELDS, type WorkerScope } from './worker-scope.js';
import { WAKE_MODES, waitForSchema } from './waits.js';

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
  // gh-325: kind='blocked' subscribes the worker to a wait — wait_for if given,
  // else the task's blockers — defaulting to wake_mode='redispatch'.
  const blockedWait = {
    wait_for: waitForSchema.optional().describe("when blocked: predicate to wait for; wake_mode defaults to redispatch"),
    wake_mode: z.enum(WAKE_MODES).optional().describe("default redispatch"),
  };
  register('post_artifact', { ...scope, kind: z.enum(['spec', 'design', 'handoff', 'note', 'review', 'blocked']), title: z.string().max(512).optional(), content: z.string().max(64000), ...blockedWait });
  register('report_evidence', { ...scope, kind: z.enum(['test_run', 'ci_check', 'review', 'coverage', 'deploy', 'contract_test', 'security_scan', 'smoke_test', 'mutation']), command: z.string().max(8192).optional(), exit_code: z.number().int().optional(), output: z.string().max(64000).optional(), ac_ids: z.array(z.string()).max(128).optional() });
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
  register('record_progress', { ...scope, status: z.enum(['started', 'progress', 'blocked', 'done', 'cancelled']), summary: z.string().min(1).max(500), details: z.string().max(20000).optional(), operation_id: z.string().max(64).optional(), ...blockedWait });
  return server;
}
