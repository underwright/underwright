# Reuse library (gh-558, gh-729)

Helper code written during real work is **harvested**, **reviewed**, and
**exposed** back to future agents.

## Lifecycle

| status           | meaning                                                       | served by `get_helper` / `search_context` |
|------------------|---------------------------------------------------------------|--------------------------------------------|
| `incomplete`     | missing quality fields (`usage`, `why`, `tests`, `test_evidence`) | no (only `get_helper include_unlisted`) |
| `candidate`      | quality-complete, awaiting review                             | yes, marked `candidate`                    |
| `in_review`      | being evaluated by a reviewer                                 | yes, marked `in_review`                    |
| `needs_revision` | review requested changes (rework)                             | no (only `get_helper include_unlisted`)    |
| `curated`        | reviewed and safe to reuse                                    | yes, marked `curated`                      |
| `deprecated`     | superseded or broken                                          | no (only `get_helper include_deprecated`)  |

`curate_helper {id, status, agent_id, reason, note}` moves a helper between
states, writes an audit event `helper/<id>/status_<status>`, and appends a
threaded row to `helper_reviews` for `in_review`, `needs_revision` and
`curated` transitions (or whenever `note` is given). `helper_reviews {id}`
returns the thread.

### Quality gate (gh-729)

- A registration that omits any of `usage`, `why`, `tests`, `test_evidence`
  lands in `incomplete` — harvested helpers start there too. Updating the
  helper (`register_helper` at the same `path`+`symbol`) with the missing
  fields promotes it to `candidate`; unchanged source updates in place
  rather than tripping dedupe.
- `curated` is refused unless **all four** quality fields are present, the
  helper has source, and `test_status` is not `failing`.
- `needs_revision` requires `note` (or `reason`) naming what must change —
  e.g. which rubric dimensions failed. The rework loop is:
  `needs_revision` → fix / attach fields via `register_helper` →
  `in_review` → `curated`.

### Quality rubric + gating score (gh-765)

`score_helper {id}` runs the deterministic rubric in
`src/helper-library.ts` (`helperRubric`). Same score for human (#766) and
automated (#767) reviewers — no judgement calls.

| dimension      | weight | hard gate | checks |
|----------------|-------:|-----------|--------|
| `has_source`   | 15 | yes | source present, ≤64 KiB |
| `safe_content` | 15 | yes | no secret-shaped strings (AWS/GitHub/Slack/Databricks keys, `password=`/`token=` literals, PEM blocks) |
| `purpose`      | 15 | yes | summary ≥10 chars + `why` |
| `test_evidence`| 20 | yes | `tests` + `test_evidence` present, `test_status != failing` |
| `usage_docs`   | 15 | no  | `usage` looks like an invocation |
| `identity`     | 10 | no  | helper-shaped path or named symbol |
| `completeness` | 10 | no  | all four quality fields present |

Decision: `approve` when no hard check fails **and** score ≥ 80
(`HELPER_RUBRIC_THRESHOLD`); otherwise `rework` and `missing[]` lists one
`<dimension_id>: <fix>` rework criterion per failing check.

### Automated review on entry (gh-767)

Every `register_helper` call that carries source content is scored by the
rubric immediately and transitioned by `auto-reviewer` (an audit identity,
not a person):

| score / hard gates | status |
|---|---|
| ≥ 85, no hard failure | `curated` (auto-approved) |
| 60–84 | `in_review` (queued for a human) |
| < 60 or any hard failure | `needs_revision` (rework criteria in the review note) |
| no source content | stays `incomplete` |

The decision note records the score and the per-dimension breakdown, and the
transition lands in `helper_reviews` + a `helper/<id>/auto_review` audit
event — auto and human reviews are distinguishable in `helper_metrics`
(`reviews_by_agent`). An explicitly supplied `status` still wins (harvests,
manual transitions), and the `curated` quality gate is final — a failing
`test_status` can never be curated, by anyone. Auto-approvals are capped at
20/day; set `review.auto_approve_helpers: false` in policy to route
high-scoring helpers to `in_review` for human sign-off instead.

### Human review via GitHub issues (gh-766)

`in_review` is the human queue. Three tools drive it end to end:

- `helper_review_queue` — read-only list of `in_review` helpers, oldest first.
- `enqueue_helper_review {repo}` — files a GitHub issue (`helper-review`
  label, `Review helper candidates <date> (N)`) whose body is one checkbox
  line per helper: id, `path#symbol`, rubric score, summary.
- `sync_helper_reviews {repo}` — scans open `helper-review` issues' comments
  for verdicts and applies them through `curate_helper`:
  `helper-review: approve <id>` → `curated`,
  `revise <id> <reason>` → `needs_revision` (note required),
  `reject <id> <reason>` → `deprecated`. The GitHub login is recorded as the
  reviewer in `helper_reviews`. Idempotent — verdicts already in effect are
  skipped; `dry_run` reports without transitioning.

The sync never approves on its own: a human comment is the only authority
for the 60–84 band. Rework re-enters by re-registering (same `path`+`symbol`)
or `curate_helper {status: in_review}`; `needs_revision` helpers are not
served until re-reviewed.

### Board UI (gh-769)

`/helpers` on the dashboard is the library browser: review queue
(`in_review` helpers, flagged), the full table filterable by `?status=`,
rubric scores, and the metrics panel — reads by tool/outcome, top-reused
helpers, lifecycle funnel, and review activity split by reviewer
(`auto-reviewer` vs humans). Linked from the board nav.

### Read telemetry + cache hits

Every `search_context` and `get_helper` call writes one `helper_reads` row:
tool, query, hit/miss, the helper ids surfaced, and the caller's
`agent_id`/`job_id`/`task_id` when provided (worker dispatches pass the
worker automatically; direct callers may pass them as optional args).
Telemetry failures never break a read.

`helper_metrics` reports the cache story:

- `reads` — hits/misses per tool (the cache-hit rate),
- `reads_by_agent` — per-agent calls and hits (who is reusing),
- `top_helpers` — most-served helper ids (reuse attribution),
- `statuses` — the curation funnel (incomplete → candidate → … → curated),
- `reviews` — review transitions by status,
- `review_latency_hours`, `first_read_at`, `last_read_at`.

## Dedupe

Each helper with source has a `content_hash`: sha256 over the body with line
endings and trailing whitespace normalized. A unique partial index
(`helpers_content_hash`) means a body can exist only once. Registering a body
that is already there, under any path and in any state including
`deprecated`, returns `{ error, duplicate_of, status }` and never creates a
new row — except at the same `(path, symbol)`, which updates that helper in
place so rework can attach quality fields to unchanged source. New content at
an existing path re-enters the gate (incomplete/candidate by the fields).
A deprecated path cannot be updated until someone curates it back.

## Harvest

The shared control plane (`serveHttp`) runs `startHelperHarvest`
(`src/helper-harvest.ts`). The first pass runs 30s after start, then one pass
every 10 minutes, and the first pass looks back 24h. Each pass:

1. lists `done` agent/node jobs that finished since the last pass
   (`recentFinishedJobs`),
2. resolves the job's commit in the control plane's repo. It tries the
   `UW-RESULT head=` value first, then `branch=`, then `uw/<task_id>`,
3. diffs that commit against its merge-base with `origin/main` (or `main`)
   and keeps added or modified files under `scripts/**`, `utils/**`,
   `helpers/**`, plus any `*validat*` file. It never takes tests, `dist/`, or
   dot-dirs, and caps each file at 64 KiB,
4. calls `harvestHelpers`. The store registers each file as an `incomplete`
   helper (no quality fields yet) with `source_job_id` and `source_task_id`,
   and logs `helper/<job>/harvested`. Harvest never overwrites a helper held
   in `in_review`, `needs_revision`, `curated`, or `deprecated`.

Disable the sweep with `UNDERWRIGHT_HELPER_HARVEST=0`. To point it at another
checkout, set `UNDERWRIGHT_HELPER_HARVEST_REPO`. Agents can also call
`harvest_helpers` with `{path, content}` files directly.

Task-scoped workers get `search_context`, `get_helper` and `register_helper`.
A worker registration is attributed to the worker's job and lands
`incomplete` until its quality fields are filled. Worker reads and searches
are attributed in `helper_reads` automatically.

## Validation

`node scripts/validate/729.mjs` exercises the lifecycle gate, rework loop,
telemetry and metrics end-to-end; `scripts/validate/765.mjs` covers the
rubric score, gate and rework criteria; `scripts/validate/558.mjs` covers
the dedupe/harvest contract. All print PASS/FAIL and exit non-zero on
failure. Unit coverage is in `test/helper-library.test.ts`.

## Codemode contract

Every helper has a stable id (`hlp-xxxxxxxx`) and a module specifier
`underwright:helper/<id>`, which `get_helper`, `register_helper`,
`list_helpers` and `search_context` all return. A future code-mode runtime
should resolve `import { x } from "underwright:helper/<id>"` by calling
`get_helper {id}` and evaluating `content` as a module of `language`. It
should import only `curated` helpers by default. A deprecated helper fails to
resolve, so a program that pins it breaks loudly instead of quietly running
stale code.
