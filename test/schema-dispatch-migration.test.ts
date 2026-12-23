import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { JOBS_INDEXES, JOBS_SCHEMA } from '../src/schema.js';

function migrationFixture() {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE tasks (id TEXT PRIMARY KEY); CREATE TABLE events(entity_type TEXT,entity_id TEXT,action TEXT); CREATE TABLE messages(from_agent TEXT,created_at TEXT);');
  db.exec(JOBS_SCHEMA);
  db.prepare("INSERT INTO tasks(id) VALUES ('t1')").run();
  return db;
}

function insertDispatch(db: Database.Database, id: string, key: string, node = 'node-a') {
  db.prepare("INSERT INTO jobs(id,task_id,agent_id,type,status,command,target_node_id,dedupe_key) VALUES (?,?,?,?,?,?,?,?)")
    .run(id, 't1', 'agent', 'node', 'running', '', node, key);
}

it('gh-348 migration cleanup uses the same case-sensitive dispatch predicate as the unique index', () => {
  const db = migrationFixture();
  // SQLite LIKE is ASCII-case-insensitive by default. This decoy must not be
  // treated as a dispatch job: only exact lowercase 'dispatch:' keys reserve a task.
  insertDispatch(db, 'job-decoy', 'Dispatch:t1');
  insertDispatch(db, 'job-valid', 'dispatch:t1');
  db.exec(JOBS_INDEXES);
  const rows = db.prepare('SELECT id,status,outcome_reason FROM jobs ORDER BY id').all() as any[];
  expect(rows.find(r => r.id === 'job-valid')).toMatchObject({ status: 'running', outcome_reason: null });
  expect(rows.find(r => r.id === 'job-decoy')).toMatchObject({ status: 'running', outcome_reason: null });
});

it('gh-348 migration retires younger active duplicates before installing the unique index', () => {
  const db = migrationFixture();
  insertDispatch(db, 'job-old', 'dispatch:t1');
  insertDispatch(db, 'job-new', 'dispatch:t1', 'node-b');
  db.exec(JOBS_INDEXES);
  const rows = db.prepare('SELECT id,status,outcome_reason FROM jobs ORDER BY id').all() as any[];
  expect(rows.find(r => r.id === 'job-old')).toMatchObject({ status: 'running', outcome_reason: null });
  expect(rows.find(r => r.id === 'job-new')).toMatchObject({ status: 'failed', outcome_reason: 'duplicate_dispatch' });
  expect(() => insertDispatch(db, 'job-third', 'dispatch:t1', 'node-c')).toThrow();
});
