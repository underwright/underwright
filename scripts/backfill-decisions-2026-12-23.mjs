#!/usr/bin/env node
/**
 * ADR-0017 backfill: seed the four 2026-12-23 chat decisions as
 * recorded_by=agent records. Fixed ids make the migration idempotent; fixed
 * decided_at values keep repeat runs deterministic. Where the exact chat time
 * was not preserved, decided_at is the normalized UTC date boundary and the
 * recorded_source says so explicitly rather than manufacturing false precision.
 *
 * Usage:
 *   node scripts/backfill-decisions-2026-12-23.mjs [sqlite-db-path]
 *
 * Store selection is the normal control-plane selection: UNDERWRIGHT_STORE /
 * DATABASE_URL win when set; otherwise the optional path (or .uw/control-plane.db)
 * is opened as SQLite.
 */
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

const root = process.cwd();
const dbPath = process.argv[2] || process.env.UNDERWRIGHT_DB || join(root, '.uw/control-plane.db');
const { openStore } = await import(pathToFileURL(join(root, 'dist/store.js')).href);
const store = await openStore(dbPath);

const CHAT_DATE_ONLY = '2026-12-23T00:00:00.000Z';
const created_by = 'backfill-2026-12-23';
const seeds = [
  {
    id: 'dec-backfill-20261223-merge-order',
    task_id: 'gh-279',
    question: 'Merge order for the three queued PRs on 2026-12-23 (#740, #747, #733)?',
    options: [
      {
        id: 'gh740-then-gh747-then-gh733',
        label: 'Merge #740, then #747, then #733',
        details: 'Order observed in the durable GitHub record: #740 merged 16:30:20Z, #747 merged 16:31:01Z, #733 merged 16:31:48Z.',
      },
      { id: 'different-order', label: 'Use a different order' },
    ],
    chosen_option: 'gh740-then-gh747-then-gh733',
    decider: 'Alan Dennis',
    decided_at: '2026-12-23T16:30:20.000Z',
    recorded_source: 'chat, 2026-12-23 (agent-recorded; exact chat time not preserved — decided_at is the first durable execution timestamp). Corroborating links: https://github.com/underwright/underwright/pull/740 https://github.com/underwright/underwright/pull/747 https://github.com/underwright/underwright/pull/733',
    github_target: 'underwright/underwright#740',
    github_comment_url: null,
  },
  {
    id: 'dec-backfill-20261223-gh279-pro',
    task_id: 'gh-279',
    question: 'Is remote-triggered auto-update a Pro feature (the gh-279 OSS/Pro boundary)?',
    options: [
      { id: 'pro', label: 'Yes — remote-triggered auto-update is a Pro feature' },
      { id: 'oss', label: 'No — include remote-triggered auto-update in OSS' },
    ],
    chosen_option: 'pro',
    decider: 'Alan Dennis',
    decided_at: '2026-12-23T18:18:28.000Z',
    recorded_source: 'chat, 2026-12-23 (agent-recorded; reaffirmed in the linked GitHub issue comment at the decided_at timestamp): https://github.com/underwright/underwright/issues/279#issuecomment-8003725208',
    github_target: 'underwright/underwright#279',
    github_comment_url: 'https://github.com/underwright/underwright/issues/279#issuecomment-8003725208',
  },
  {
    id: 'dec-backfill-20261223-gh208-adr',
    task_id: 'gh-208',
    question: 'Build-vs-adopt direction for the gh-208 worker PRs?',
    options: [
      { id: 'build', label: 'Build the gh-208 implementation behind the dialect seam' },
      { id: 'adopt', label: 'Adopt an existing alternative instead of building' },
    ],
    chosen_option: 'build',
    decider: 'Alan Dennis',
    decided_at: CHAT_DATE_ONLY,
    recorded_source: 'chat, 2026-12-23 (agent-recorded; exact chat time not preserved — decided_at is normalized to the UTC date boundary). Corroborating issue: https://github.com/underwright/underwright/issues/208',
    github_target: 'underwright/underwright#208',
    github_comment_url: null,
  },
  {
    id: 'dec-backfill-20261223-olh-fleet-grant',
    task_id: 'gh-open-lakehouse-azure-2',
    question: 'Grant the fleet account write permission for alandennis1024/open-lakehouse-azure so OLH PRs #11/#12 can proceed?',
    options: [
      { id: 'grant', label: 'Grant fleet-account write permission' },
      { id: 'deny', label: 'Deny fleet-account write permission' },
    ],
    chosen_option: 'grant',
    decider: 'Alan Dennis',
    decided_at: CHAT_DATE_ONLY,
    recorded_source: 'chat, 2026-12-23 (agent-recorded; exact chat time not preserved — decided_at is normalized to the UTC date boundary). Affected external PRs: https://github.com/alandennis1024/open-lakehouse-azure/pull/11 https://github.com/alandennis1024/open-lakehouse-azure/pull/12',
    github_target: 'alandennis1024/open-lakehouse-azure#11',
    github_comment_url: null,
  },
];

let failed = 0;
for (const seed of seeds) {
  try {
    const res = await store.backfillDecision({ ...seed, created_by });
    if (res?.error) {
      console.log(`FAIL ${seed.id} — ${res.error}`);
      failed++;
    } else if (res?.skipped) {
      console.log(`SKIP ${seed.id} — already exists`);
    } else {
      console.log(`SEEDED ${seed.id} — decided_at=${seed.decided_at} target=${seed.github_target}`);
    }
  } catch (error) {
    console.log(`FAIL ${seed.id} — ${error instanceof Error ? error.message : String(error)}`);
    failed++;
  }
}
await store.close();

if (failed) {
  console.error(`${failed} backfill seed(s) failed`);
  process.exit(1);
}
console.log(`Backfill complete: ${seeds.length} deterministic records processed`);
