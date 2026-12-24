#!/usr/bin/env node
/**
 * ADR-0017 backfill: seed the four 2026-12-23 chat decisions as
 * recorded_by_agent records (append-only). Idempotent by fixed decision ids.
 */
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

const root = process.cwd();
const dbPath = process.argv[2] || process.env.UNDERWRIGHT_DB || join(root, '.uw/control-plane.db');
const { SqliteStore } = await import(pathToFileURL(join(root, 'dist/store.js')).href);
const store = new SqliteStore(dbPath);

const source = 'chat, 2026-12-23 (agent-recorded backfill; see linked GitHub issue comments)';
const seeds = [
  {
    id: 'dec-backfill-20261223-merge-order',
    task_id: 'gh-279',
    question: 'Merge order for the three queued PRs (2026-12-23)?',
    options: [
      { id: 'as-landed', label: 'Use the merge order agreed in chat on 2026-12-23' },
      { id: 'other', label: 'Different order' },
    ],
    chosen_option: 'as-landed',
    decider: 'Alan Dennis',
  },
  {
    id: 'dec-backfill-20261223-gh279-pro',
    task_id: 'gh-279',
    question: 'Is remote-triggered auto-update a Pro feature (gh-279 boundary)?',
    options: [
      { id: 'pro', label: 'Yes — remote-triggered auto-update is a Pro feature' },
      { id: 'oss', label: 'No — include in OSS' },
    ],
    chosen_option: 'pro',
    decider: 'Alan Dennis',
  },
  {
    id: 'dec-backfill-20261223-gh208-adr',
    task_id: 'gh-208',
    question: 'Build-vs-adopt direction for gh-208 worker PRs?',
    options: [
      { id: 'build', label: 'Build (direction chosen in chat 2026-12-23)' },
      { id: 'adopt', label: 'Adopt existing alternative' },
    ],
    chosen_option: 'build',
    decider: 'Alan Dennis',
  },
  {
    id: 'dec-backfill-20261223-olh-fleet-grant',
    task_id: 'gh-279',
    question: 'Grant OLH fleet-account permission for the external repo?',
    options: [
      { id: 'grant', label: 'Grant fleet-account permission (as agreed 2026-12-23)' },
      { id: 'deny', label: 'Deny' },
    ],
    chosen_option: 'grant',
    decider: 'Alan Dennis',
  },
];

for (const s of seeds) {
  const existing = store.getDecision(s.id);
  if (existing) { console.log(`SKIP ${s.id} (exists)`); continue; }
  const task = store.getTask(s.task_id);
  if (!task) { console.log(`SKIP ${s.id} (missing task ${s.task_id})`); continue; }
  // insert as decided, agent-recorded (append-only backfill)
  const now = new Date().toISOString();
  store.db.prepare(`INSERT OR IGNORE INTO decisions (id, task_id, question, options, status, chosen_option, decider, decided_at, recorded_by, recorded_source, expires_at, default_option, supersedes, gate, github_comment_url, github_target, created_by, created_at, updated_at)
    VALUES (@id,@task_id,@question,@options,'decided',@chosen_option,@decider,@decided_at,'agent',@recorded_source,NULL,NULL,NULL,'',NULL,NULL,'backfill',@created_at,@updated_at)`).run({
    id: s.id, task_id: s.task_id, question: s.question, options: JSON.stringify(s.options),
    chosen_option: s.chosen_option, decider: s.decider, decided_at: now, recorded_source: source, created_at: now, updated_at: now,
  });
  store.log('decision', s.id, 'backfilled', 'backfill', { task_id: s.task_id, recorded_by: 'agent', source });
  console.log(`SEEDED ${s.id}`);
}
store.close();
