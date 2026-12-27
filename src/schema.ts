// Underwright control-plane schema. Local-first: one SQLite file per workspace.
// Portable edge DDL used by both backends and applied on existing databases.

/** Artifact kinds. `blocked` is an escalation record, not a dependency edge. */
export const ARTIFACT_KINDS = ["spec", "design", "handoff", "note", "review", "blocked"] as const;

export const ARTIFACT_KIND_SQL = ARTIFACT_KINDS.map((kind) => `'${kind}'`).join(",");

export function isArtifactKind(kind: string): boolean {
  return (ARTIFACT_KINDS as readonly string[]).includes(kind);
}

export const LEDGER_STATUSES = ["started", "progress", "blocked", "done", "cancelled"] as const;

/** Append-only per-task progress ledger (gh-112). operation_id is the
 *  idempotency key: retrying the same operation_id + payload returns the
 *  prior row; reusing it with a different payload is an error. Portable DDL —
 *  shared by SQLite and Postgres. */
export const LEDGER_SCHEMA = `
CREATE TABLE IF NOT EXISTS task_ledger (
  operation_id TEXT PRIMARY KEY,
  task_id      TEXT NOT NULL REFERENCES tasks(id),
  agent_id     TEXT NOT NULL,
  job_id       TEXT,
  attempt_id   TEXT,
  status       TEXT NOT NULL CHECK (status IN ('started','progress','blocked','done','cancelled')),
  summary      TEXT NOT NULL,
  details      TEXT NOT NULL DEFAULT '',
  created_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS task_ledger_task ON task_ledger(task_id, created_at);
`;

/** ADR-0017: human decisions persisted as structured board records.
 *  Portable DDL (SQLite + Postgres): no engine-specific defaults; store
 *  methods set timestamps explicitly. */
export const DECISIONS_SCHEMA = `
CREATE TABLE IF NOT EXISTS decisions (
  id              TEXT PRIMARY KEY,
  task_id         TEXT NOT NULL REFERENCES tasks(id),
  question        TEXT NOT NULL,
  options         TEXT NOT NULL DEFAULT '[]',
  status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','decided','expired')),
  chosen_option   TEXT,
  decider         TEXT,
  expected_decider TEXT,
  decided_at      TEXT,
  recorded_by     TEXT NOT NULL DEFAULT 'human',
  recorded_source TEXT NOT NULL DEFAULT '',
  expires_at      TEXT,
  default_option  TEXT,
  supersedes      TEXT REFERENCES decisions(id),
  gate            TEXT NOT NULL DEFAULT '',
  github_comment_url TEXT,
  github_target   TEXT,
  created_by      TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS decisions_task ON decisions(task_id, status, created_at);
CREATE INDEX IF NOT EXISTS decisions_status ON decisions(status, created_at);
`;

export const TASK_DEPENDENCIES_SCHEMA = `
CREATE TABLE IF NOT EXISTS task_dependencies (
  task_id TEXT NOT NULL REFERENCES tasks(id),
  blocker_id TEXT NOT NULL REFERENCES tasks(id),
  PRIMARY KEY (task_id, blocker_id),
  CHECK (task_id <> blocker_id)
);
CREATE INDEX IF NOT EXISTS task_dependencies_blocker ON task_dependencies(blocker_id);
`;

export const JOBS_SCHEMA = `
CREATE TABLE IF NOT EXISTS jobs (
  id           TEXT PRIMARY KEY,
  task_id      TEXT REFERENCES tasks(id),
  agent_id     TEXT NOT NULL,
  type         TEXT NOT NULL CHECK (type IN ('test','build','deploy','review','agent','node')),
  status       TEXT NOT NULL DEFAULT 'queued'
               CHECK (status IN ('queued','running','done','failed')),
  command      TEXT NOT NULL,
  host         TEXT,
  target_agent_id TEXT,
  runner_id    TEXT,
  lease_token  TEXT,
  lease_expires TEXT,
  agent_spec   TEXT,
  result       TEXT NOT NULL DEFAULT '',
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  started_at   TEXT,
  finished_at  TEXT,
  target_node_id TEXT,
  node_spec TEXT,
  attempt_id TEXT,
  session_id TEXT,
  dedupe_key TEXT,
  retry_of TEXT,
  receipt_digest TEXT,
  receipt_status TEXT,
  outcome_reason TEXT,
  result_metadata TEXT
);
`;

export const JOBS_INDEXES = `
CREATE INDEX IF NOT EXISTS jobs_target_node ON jobs(target_node_id, status, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS jobs_active_dedupe ON jobs(target_node_id, dedupe_key)
  WHERE status IN ('queued','running') AND dedupe_key IS NOT NULL AND target_node_id IS NOT NULL;
-- gh-348: pull-through dispatch is fleet-global per task, not per node. Keep
-- the oldest live dispatch attempt and retire later duplicates before creating
-- the partial unique index; the loser may already be running and will stop
-- when its next lease renewal is refused.
UPDATE jobs SET status='failed', finished_at=datetime('now'), outcome_reason='duplicate_dispatch',
  result='superseded by an older live dispatch job for the same task'
WHERE type='node' AND substr(dedupe_key,1,9)='dispatch:' AND status IN ('queued','running')
  AND EXISTS (
    SELECT 1 FROM jobs older
    WHERE older.task_id=jobs.task_id AND older.type='node' AND substr(older.dedupe_key,1,9)='dispatch:'
      AND older.status IN ('queued','running') AND older.rowid < jobs.rowid
  );
CREATE UNIQUE INDEX IF NOT EXISTS jobs_active_dispatch_task ON jobs(task_id)
  WHERE type='node' AND substr(dedupe_key,1,9)='dispatch:' AND status IN ('queued','running');
CREATE INDEX IF NOT EXISTS jobs_expired_leases ON jobs(type, status, lease_expires);
CREATE INDEX IF NOT EXISTS events_entity_action ON events(entity_type, entity_id, action);
CREATE INDEX IF NOT EXISTS messages_from_created ON messages(from_agent, created_at);
`;

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS tasks (
  id            TEXT PRIMARY KEY,
  title         TEXT NOT NULL,
  description   TEXT NOT NULL DEFAULT '',
  spec_ref      TEXT,                    -- path/URI to the governing spec artifact
  ac_ids        TEXT NOT NULL DEFAULT '[]',  -- acceptance criterion ids from the spec
  type          TEXT NOT NULL DEFAULT 'feature',  -- drives Definition-of-Done rules
  severity      TEXT NOT NULL DEFAULT 'normal',   -- low|normal|high|critical
  estimate      TEXT NOT NULL DEFAULT '',          -- S|M|L (agent-sessions); empty = unestimated
  cluster       TEXT NOT NULL DEFAULT '',          -- batching key for shared-branch clusters (gh-85)
  review_of     TEXT,                              -- subject task id when type is review
  review_kind   TEXT,                              -- code | design; set with review_of
  status        TEXT NOT NULL DEFAULT 'open'
                CHECK (status IN ('open','claimed','in_review','done','blocked')),
  priority      INTEGER NOT NULL DEFAULT 2,
  ownership     TEXT NOT NULL DEFAULT '{}',  -- {"paths": [...globs], "symbols": [...]}
  created_by    TEXT NOT NULL DEFAULT 'human',
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

${TASK_DEPENDENCIES_SCHEMA}

CREATE TABLE IF NOT EXISTS claims (
  task_id        TEXT PRIMARY KEY REFERENCES tasks(id),
  agent_id       TEXT NOT NULL,
  lease_expires  TEXT NOT NULL,          -- ISO8601; reclaimable after expiry
  scope          TEXT NOT NULL DEFAULT '{}',
  created_at     TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS artifacts (
  id          TEXT PRIMARY KEY,
  task_id     TEXT REFERENCES tasks(id),
  agent_id    TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN (${ARTIFACT_KIND_SQL})),
  title       TEXT NOT NULL DEFAULT '',
  content     TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS evidence (
  id          TEXT PRIMARY KEY,
  task_id     TEXT NOT NULL REFERENCES tasks(id),
  agent_id    TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('test_run','ci_check','review','coverage','deploy','contract_test','security_scan','smoke_test','mutation')),
  command     TEXT NOT NULL DEFAULT '',
  exit_code   INTEGER,
  output      TEXT NOT NULL DEFAULT '',
  ac_ids      TEXT NOT NULL DEFAULT '[]',  -- which acceptance criteria this proves
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS helpers (
  id          TEXT PRIMARY KEY,
  agent_id    TEXT NOT NULL,
  path        TEXT NOT NULL,             -- file path or module
  symbol      TEXT NOT NULL DEFAULT '',  -- exported symbol name
  kind        TEXT NOT NULL CHECK (kind IN ('util','pattern','config','fixture')),
  summary     TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (path, symbol)
);

${JOBS_SCHEMA}

CREATE TABLE IF NOT EXISTS locks (
  resource      TEXT PRIMARY KEY,       -- file glob, folder, or entity ref (e.g. "src/db/**", "gh-3")
  agent_id      TEXT NOT NULL,
  task_id       TEXT,
  lease_expires TEXT NOT NULL,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

${LEDGER_SCHEMA}

${DECISIONS_SCHEMA}

CREATE TABLE IF NOT EXISTS messages (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  to_agent    TEXT NOT NULL,
  from_agent  TEXT NOT NULL,
  task_id     TEXT,
  body        TEXT NOT NULL,
  read        INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS watches (
  agent_id    TEXT NOT NULL,
  task_id     TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (agent_id, task_id)
);

-- Code index (tree-sitter): symbol definitions + name references, per file.
CREATE TABLE IF NOT EXISTS code_files (
  path        TEXT PRIMARY KEY,
  hash        TEXT NOT NULL,             -- sha256 of content; unchanged hash = skip reparse
  indexed_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS code_symbols (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  path      TEXT NOT NULL REFERENCES code_files(path) ON DELETE CASCADE,
  name      TEXT NOT NULL,
  kind      TEXT NOT NULL,               -- function|class|method|interface|type|enum|variable
  line      INTEGER NOT NULL,
  end_line  INTEGER NOT NULL,
  exported  INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS code_symbols_name ON code_symbols(name);
CREATE INDEX IF NOT EXISTS code_symbols_path ON code_symbols(path);
CREATE TABLE IF NOT EXISTS code_refs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  path       TEXT NOT NULL REFERENCES code_files(path) ON DELETE CASCADE,
  name       TEXT NOT NULL,              -- referenced identifier
  line       INTEGER NOT NULL,
  container  TEXT NOT NULL DEFAULT ''    -- enclosing symbol name ('' = top level)
);
CREATE INDEX IF NOT EXISTS code_refs_name ON code_refs(name);
CREATE INDEX IF NOT EXISTS code_refs_path ON code_refs(path);

-- Append-only audit log: every mutation lands here.
CREATE TABLE IF NOT EXISTS events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  entity_type TEXT NOT NULL,
  entity_id   TEXT NOT NULL,
  action      TEXT NOT NULL,
  actor       TEXT NOT NULL,
  data        TEXT NOT NULL DEFAULT '{}',
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Full-text search over artifacts + helpers.
CREATE VIRTUAL TABLE IF NOT EXISTS search_idx USING fts5(
  entity_type, entity_id, title, content,
  tokenize = 'porter unicode61'
);
`;

// Additive Postgres migration; keep the job shape beside the SQLite source.
export const PG_JOBS_MIGRATION = `
ALTER TABLE jobs DROP CONSTRAINT IF EXISTS jobs_type_check;
ALTER TABLE jobs ADD CONSTRAINT jobs_type_check CHECK (type IN ('test','build','deploy','review','agent','node'));
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS host TEXT;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS target_agent_id TEXT;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS runner_id TEXT;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS lease_token TEXT;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS lease_expires TIMESTAMPTZ;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS agent_spec TEXT;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS target_node_id TEXT;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS node_spec TEXT;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS attempt_id TEXT;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS session_id TEXT;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS dedupe_key TEXT;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS retry_of TEXT;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS receipt_digest TEXT;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS receipt_status TEXT;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS outcome_reason TEXT;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS result_metadata TEXT;
CREATE INDEX IF NOT EXISTS jobs_target_node ON jobs(target_node_id, status, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS jobs_active_dedupe ON jobs(target_node_id, dedupe_key)
  WHERE status IN ('queued','running') AND dedupe_key IS NOT NULL AND target_node_id IS NOT NULL;
-- gh-348: same fleet-global dispatch uniqueness migration for Postgres. Keep
-- the oldest live attempt; later duplicates are failed so their next renewal
-- stops the duplicate child instead of silently overwriting shared work.
WITH ranked AS (
  SELECT id, row_number() OVER (PARTITION BY task_id ORDER BY created_at ASC, id ASC) AS rn
  FROM jobs
  WHERE type='node' AND substr(dedupe_key,1,9)='dispatch:' AND status IN ('queued','running')
)
UPDATE jobs j SET status='failed', finished_at=now(), outcome_reason='duplicate_dispatch',
  result='superseded by an older live dispatch job for the same task'
FROM ranked r WHERE j.id=r.id AND r.rn > 1;
CREATE UNIQUE INDEX IF NOT EXISTS jobs_active_dispatch_task ON jobs(task_id)
  WHERE type='node' AND substr(dedupe_key,1,9)='dispatch:' AND status IN ('queued','running');
CREATE INDEX IF NOT EXISTS jobs_active_node_task ON jobs(task_id)
  WHERE type='node' AND status IN ('queued','running');
CREATE INDEX IF NOT EXISTS jobs_node_dispatch_recent_failures ON jobs(target_node_id, finished_at)
  WHERE type='node' AND status='failed' AND substr(dedupe_key,1,9)='dispatch:';
CREATE INDEX IF NOT EXISTS jobs_node_task_finished ON jobs(task_id, finished_at)
  WHERE type='node' AND status IN ('failed','done');
UPDATE jobs SET status='queued' WHERE status='running' AND lease_expires IS NULL AND type <> 'node';
`;

// Widen artifacts.kind on databases created before the blocked escalation kind.
export const PG_ARTIFACTS_MIGRATION = `
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT con.conname
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    WHERE rel.relname = 'artifacts' AND con.contype = 'c'
      AND pg_get_constraintdef(con.oid) ILIKE '%kind%'
  LOOP
    EXECUTE format('ALTER TABLE artifacts DROP CONSTRAINT %I', r.conname);
  END LOOP;
END $$;
ALTER TABLE artifacts ADD CONSTRAINT artifacts_kind_check CHECK (kind IN (${ARTIFACT_KIND_SQL}));
`;

// gh-530: Add other_strikes column to harness_health for tracking unclassifiable instant failures.
export const PG_HARNESS_HEALTH_MIGRATION = `
ALTER TABLE harness_health ADD COLUMN IF NOT EXISTS other_strikes INTEGER NOT NULL DEFAULT 0;
`;

/** gh-755: admin-set operational state, additive on existing `nodes` tables.
 *  Separate from `nodes.state` (enrollment lifecycle) so a paused node keeps
 *  its credential, session and visibility. Both backends migrate from this list. */
export const NODE_OPERATIONAL_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ["operational_state", "TEXT NOT NULL DEFAULT 'running'"],
  ["operational_reason", "TEXT"],
  ["operational_actor", "TEXT"],
  ["operational_at", "TEXT"],
];

/** Portable additive node enrollment schema. ISO timestamps sort consistently on both stores. */
export const NODES_SCHEMA = `
CREATE TABLE IF NOT EXISTS nodes (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('approved','revoked','draining')),
  policy_json TEXT NOT NULL, created_at TEXT NOT NULL, last_seen_at TEXT,
  last_poll_at TEXT,
  session_epoch TEXT, session_expires_at TEXT, capabilities_json TEXT NOT NULL DEFAULT '{}',
  capabilities_version INTEGER NOT NULL DEFAULT 0, capabilities_observed_at TEXT,
  active_job_ids TEXT,
  operational_state TEXT NOT NULL DEFAULT 'running', operational_reason TEXT,
  operational_actor TEXT, operational_at TEXT
);
CREATE TABLE IF NOT EXISTS node_enrollments (
  id TEXT PRIMARY KEY, code_hash TEXT NOT NULL, device_secret_hash TEXT NOT NULL,
  metadata_json TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('pending','approved','rejected','redeemed')),
  expires_at TEXT NOT NULL, approved_by TEXT, approved_at TEXT,
  node_id TEXT REFERENCES nodes(id), redeemed_at TEXT
);
CREATE INDEX IF NOT EXISTS node_enrollments_expiry ON node_enrollments(expires_at);
-- gh-657: admin-minted, single-node enrollment tokens. Only the hash is stored;
-- the secret is shown once at mint. enrollment_id links the enrollment it opened.
CREATE TABLE IF NOT EXISTS node_enroll_tokens (
  id TEXT PRIMARY KEY, label TEXT NOT NULL, secret_hash TEXT NOT NULL UNIQUE,
  policy_json TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL, enrollment_id TEXT, used_at TEXT, revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS node_enroll_tokens_enrollment ON node_enroll_tokens(enrollment_id);
CREATE TABLE IF NOT EXISTS node_tokens (
  id TEXT PRIMARY KEY, node_id TEXT NOT NULL REFERENCES nodes(id), secret_hash TEXT NOT NULL UNIQUE,
  scopes_json TEXT NOT NULL, expires_at TEXT NOT NULL, revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS node_tokens_node ON node_tokens(node_id);
CREATE TABLE IF NOT EXISTS node_workers (
  secret_hash TEXT PRIMARY KEY, node_id TEXT NOT NULL, token_id TEXT NOT NULL,
  session_id TEXT NOT NULL, task_id TEXT NOT NULL, agent_id TEXT NOT NULL,
  job_id TEXT NOT NULL UNIQUE, attempt_id TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS node_rate_limits (
  bucket TEXT PRIMARY KEY, window_start TEXT NOT NULL, attempts INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS node_auth_failures (
  fingerprint TEXT PRIMARY KEY,
  failures INTEGER NOT NULL,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  next_retry_at TEXT NOT NULL
);
-- gh-279: desired-build pin. One row per scope ('all_nodes_v1' today); nodes
-- consume it on heartbeat, verify the artifact, and converge. Absent row = no pin.
CREATE TABLE IF NOT EXISTS node_build_pin (
  id TEXT PRIMARY KEY, version TEXT NOT NULL,
  artifact_url TEXT, artifact_sha256 TEXT, artifact_signature TEXT,
  set_by TEXT NOT NULL, set_at TEXT NOT NULL
);
/** gh-487: last-observed subscription-seat state per (provider, account, seat,
 *  node), fed by Metewright ship batches; transitions emit seat.* outbox events.
 *  observation_keys dedups shipped batches by metewright idempotency key.
 *  gh-560: facts/doc/observation_id carry the raw signal alongside the state. */
CREATE TABLE IF NOT EXISTS seat_states (
  provider TEXT NOT NULL,
  account_key TEXT NOT NULL DEFAULT '',
  seat TEXT NOT NULL,
  node TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  detail TEXT,
  updated_at TEXT NOT NULL,
  facts TEXT,
  doc TEXT,
  observation_id TEXT,
  PRIMARY KEY (provider, account_key, seat, node)
);
/** gh-566: Metewright return-to-rotation estimate per seat — when a down
 *  seat is projected back into rotation, with the estimator's confidence.
 *  Companion to seat_states (additive on existing databases); a live report
 *  clears the row. */
CREATE TABLE IF NOT EXISTS seat_return_estimates (
  provider TEXT NOT NULL,
  account_key TEXT NOT NULL DEFAULT '',
  seat TEXT NOT NULL,
  node TEXT NOT NULL DEFAULT '',
  returns_at TEXT NOT NULL,
  confidence TEXT,
  observed_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (provider, account_key, seat, node)
);
CREATE TABLE IF NOT EXISTS observation_keys (
  idempotency_key TEXT PRIMARY KEY,
  received_at TEXT NOT NULL
);
/** gh-436: journal of every accepted observation (raw doc + index columns)
 *  so the failure stream is auditable and downstream consumers can replay
 *  — dedup already guaranteed by observation_keys. */
CREATE TABLE IF NOT EXISTS observation_journal (
  id TEXT PRIMARY KEY,
  signal_type TEXT,
  provider TEXT,
  seat TEXT,
  observed_at TEXT,
  received_at TEXT NOT NULL,
  doc TEXT NOT NULL
);
/** gh-489: per-request-billing harnesses (perplexity/pplx) have no vendor
 *  quota window — the daily invocation counter IS the budget. Auditable in
 *  the store, not in memory; day keys are UTC. */
CREATE TABLE IF NOT EXISTS billing_usage (
  provider TEXT NOT NULL,
  day TEXT NOT NULL,
  invocations INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (provider, day)
);
/** gh-490: latest quota-window reads per seat (fed by metewright ship
 *  quota_usage signals). window_key = duration/limit_kind/model so a seat's
 *  5h and weekly windows stay distinct.
 *  gh-560: unit/used_value/limit_value/remaining carry the absolute counters
 *  the probe reported (percent_used stays a real percent: used/limit*100);
 *  facts is the parsed signal.facts JSON, doc the raw observation, and
 *  observation_id joins back to observation_journal. */
CREATE TABLE IF NOT EXISTS seat_quota_windows (
  provider TEXT NOT NULL,
  account_key TEXT NOT NULL DEFAULT '',
  seat TEXT NOT NULL,
  node TEXT NOT NULL DEFAULT '',
  window_key TEXT NOT NULL,
  percent_used REAL,
  reset_at TEXT,
  observed_at TEXT NOT NULL,
  unit TEXT,
  used_value REAL,
  limit_value REAL,
  remaining REAL,
  facts TEXT,
  doc TEXT,
  observation_id TEXT,
  PRIMARY KEY (provider, account_key, seat, node, window_key)
);
/** gh-560: latest observation of ANY signal type per seat — a queryable
 *  surface for signals without a dedicated projection (account_details,
 *  failure_observation, collector_health, ...). quota_usage/seat_state rows
 *  land here too so one table answers "what did this seat last report". */
CREATE TABLE IF NOT EXISTS seat_signal_latest (
  provider TEXT NOT NULL,
  account_key TEXT NOT NULL DEFAULT '',
  seat TEXT NOT NULL,
  node TEXT NOT NULL DEFAULT '',
  signal_type TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  unit TEXT,
  facts TEXT,
  doc TEXT NOT NULL,
  observation_id TEXT,
  PRIMARY KEY (provider, account_key, seat, node, signal_type)
);
/** gh-490: tasks parked until a constrained seat's reset passes — a timed
 *  deferral, not a drop; the formation loop clears the row at defer_until. */
CREATE TABLE IF NOT EXISTS dispatch_deferrals (
  task_id TEXT PRIMARY KEY,
  harness TEXT NOT NULL,
  defer_until TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL
);
/** Provider-level quota exhaustion observed from job results — keyed by
 *  provider (harness id), not node+harness, because subscription quota is
 *  per-account: claude exhausted on one node is exhausted fleet-wide. */
CREATE TABLE IF NOT EXISTS provider_quota (
  provider TEXT PRIMARY KEY,
  state TEXT NOT NULL,
  resets_at TEXT,
  observed_at TEXT NOT NULL,
  source_job_id TEXT,
  reason TEXT
);
/** Node-local harness breakage observed from job results — keyed (node,
 *  harness) because a broken install/auth is the node's problem, not the
 *  account's. state='broken' with retry_at = next permitted attempt
 *  (escalating backoff); a successful job clears the row — self-healing.
 *  other_strikes tracks unclassifiable instant failures separately. */
CREATE TABLE IF NOT EXISTS harness_health (
  node_id TEXT NOT NULL,
  harness TEXT NOT NULL,
  state TEXT NOT NULL,
  strikes INTEGER NOT NULL DEFAULT 0,
  other_strikes INTEGER NOT NULL DEFAULT 0,
  retry_at TEXT,
  last_error TEXT,
  source_job_id TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (node_id, harness)
);
`;

/** gh-64: durable receipts for scheduled activities. One row per
 *  (schedule name, cadence slot); the primary key is the no-double-fire
 *  guarantee across serve restarts and concurrent servers. Portable DDL. */
export const SCHEDULE_FIRINGS_SCHEMA = `
CREATE TABLE IF NOT EXISTS schedule_firings (
  name        TEXT NOT NULL,
  slot        TEXT NOT NULL,
  fired_at    TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'running',
  detail      TEXT,
  finished_at TEXT,
  PRIMARY KEY (name, slot)
);
`;

/** gh-326: durable event outbox. One row per canonical lifecycle transition,
 *  written by Store.log() inside the same transaction as the state change.
 *  `id` is the monotonic cursor consumers tail with GET /events?after=<id>;
 *  `outbox_deliveries` holds each webhook subscriber's cursor + retry state.
 *  gh-352: `lease_owner`/`lease_until` are a per-subscriber delivery lease so
 *  several control-plane replicas on one store never deliver the same
 *  subscriber concurrently (ISO-8601 text, compared lexically). */
export const OUTBOX_SCHEMA_SQLITE = `
CREATE TABLE IF NOT EXISTS outbox_events (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id     TEXT NOT NULL UNIQUE,
  event_type   TEXT NOT NULL,
  entity_type  TEXT NOT NULL,
  entity_id    TEXT NOT NULL,
  task_id      TEXT,
  actor        TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS outbox_events_type ON outbox_events(event_type, id);
CREATE TABLE IF NOT EXISTS outbox_deliveries (
  subscriber      TEXT PRIMARY KEY,
  cursor          INTEGER NOT NULL DEFAULT 0,
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT,
  last_status     INTEGER,
  last_error      TEXT,
  delivered       INTEGER NOT NULL DEFAULT 0,
  dead_lettered   INTEGER NOT NULL DEFAULT 0,
  updated_at      TEXT NOT NULL,
  lease_owner     TEXT,
  lease_until     TEXT
);
`;

/** Postgres sequences commit out of order across concurrent transactions, so
 *  a tailing reader could skip a row whose id commits late. Rows land with
 *  id NULL; PgStore.sequenceOutbox() assigns the cursor id after commit under
 *  an advisory lock, so a visible id N implies every id < N is visible too. */
export const OUTBOX_SCHEMA_PG = `
CREATE TABLE IF NOT EXISTS outbox_events (
  row_id       BIGSERIAL PRIMARY KEY,
  id           BIGINT UNIQUE,
  event_id     TEXT NOT NULL UNIQUE,
  event_type   TEXT NOT NULL,
  entity_type  TEXT NOT NULL,
  entity_id    TEXT NOT NULL,
  task_id      TEXT,
  actor        TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS outbox_events_type ON outbox_events(event_type, id);
CREATE INDEX IF NOT EXISTS outbox_events_unsequenced ON outbox_events(row_id) WHERE id IS NULL;
CREATE TABLE IF NOT EXISTS outbox_deliveries (
  subscriber      TEXT PRIMARY KEY,
  cursor          BIGINT NOT NULL DEFAULT 0,
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT,
  last_status     INTEGER,
  last_error      TEXT,
  delivered       INTEGER NOT NULL DEFAULT 0,
  dead_lettered   INTEGER NOT NULL DEFAULT 0,
  updated_at      TEXT NOT NULL,
  lease_owner     TEXT,
  lease_until     TEXT
);
ALTER TABLE outbox_deliveries ADD COLUMN IF NOT EXISTS lease_owner TEXT;
ALTER TABLE outbox_deliveries ADD COLUMN IF NOT EXISTS lease_until TEXT;
`;

// gh-558: reuse library. Helpers carry their source (content), a content hash
// for dedupe, and a lifecycle status (candidate → curated → deprecated). Both
// backends add these columns from this one list (SQLite: user_version
// migration; Postgres: ADD COLUMN IF NOT EXISTS) so the shapes cannot drift.
export const HELPER_STATUSES = ["incomplete", "candidate", "in_review", "needs_revision", "curated", "deprecated"] as const;
export type HelperStatus = typeof HELPER_STATUSES[number];
/** gh-729: only these statuses may be served by search_context / get_helper.
 *  incomplete and needs_revision are work-in-progress; deprecated is dead. */
export const HELPER_SERVABLE_STATUSES = ["candidate", "in_review", "curated"] as const;
export const HELPER_LIBRARY_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ["content", "TEXT NOT NULL DEFAULT ''"],
  ["content_hash", "TEXT NOT NULL DEFAULT ''"],
  ["status", "TEXT NOT NULL DEFAULT 'candidate'"],
  ["usage", "TEXT NOT NULL DEFAULT ''"],
  ["why", "TEXT NOT NULL DEFAULT ''"],
  ["tests", "TEXT NOT NULL DEFAULT ''"],
  ["test_evidence", "TEXT NOT NULL DEFAULT ''"],
  ["test_status", "TEXT NOT NULL DEFAULT ''"],
  ["language", "TEXT NOT NULL DEFAULT ''"],
  ["rubric_score", "INTEGER"],
  ["rubric_json", "TEXT NOT NULL DEFAULT ''"],
  ["source_job_id", "TEXT"],
  ["source_task_id", "TEXT"],
  ["updated_at", "TEXT"],
];
// Partial unique index: one helper per content hash; legacy metadata-only
// rows (empty hash) are exempt. Same DDL is valid on SQLite and Postgres.
export const HELPERS_INDEXES = `
CREATE UNIQUE INDEX IF NOT EXISTS helpers_content_hash ON helpers(content_hash) WHERE content_hash <> '';
CREATE INDEX IF NOT EXISTS helpers_status ON helpers(status);
`;

// gh-729: read telemetry — every search_context/get_helper call leaves a row,
// so cache hits (a helper actually fetched) and misses are measurable and
// attributable to the calling agent/job/task. One row per call.
const HELPER_READS_COLS = `
  tool        TEXT NOT NULL,             -- search_context | get_helper
  query       TEXT NOT NULL DEFAULT '',
  hit         INTEGER NOT NULL,          -- 1 = a helper was returned/fetched
  helper_ids  TEXT NOT NULL DEFAULT '[]',-- JSON array of helper ids surfaced
  agent_id    TEXT NOT NULL DEFAULT '',
  job_id      TEXT,
  task_id     TEXT`;
export const HELPER_READS_SCHEMA_SQLITE = `
CREATE TABLE IF NOT EXISTS helper_reads (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,${HELPER_READS_COLS},
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS helper_reads_created ON helper_reads(created_at);
CREATE INDEX IF NOT EXISTS helper_reads_agent ON helper_reads(agent_id);
`;
export const HELPER_READS_SCHEMA_PG = `
CREATE TABLE IF NOT EXISTS helper_reads (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,${HELPER_READS_COLS},
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS helper_reads_created ON helper_reads(created_at);
CREATE INDEX IF NOT EXISTS helper_reads_agent ON helper_reads(agent_id);
`;

// gh-729: threaded reviewer notes — each needs_revision/in_review/curated
// transition may carry a note; the thread is the review record.
const HELPER_REVIEWS_COLS = `
  helper_id   TEXT NOT NULL REFERENCES helpers(id),
  agent_id    TEXT NOT NULL,
  status      TEXT NOT NULL,
  note        TEXT NOT NULL DEFAULT ''`;
export const HELPER_REVIEWS_SCHEMA_SQLITE = `
CREATE TABLE IF NOT EXISTS helper_reviews (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,${HELPER_REVIEWS_COLS},
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS helper_reviews_helper ON helper_reviews(helper_id);
`;
export const HELPER_REVIEWS_SCHEMA_PG = `
CREATE TABLE IF NOT EXISTS helper_reviews (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,${HELPER_REVIEWS_COLS},
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS helper_reviews_helper ON helper_reviews(helper_id);
`;
