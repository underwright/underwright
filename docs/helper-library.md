# Reuse library (gh-558)

Helper code written during real work is **harvested**, **curated**, and
**exposed** back to future agents.

## Lifecycle

| status       | meaning                                         | served by `get_helper` / `search_context` |
|--------------|-------------------------------------------------|-------------------------------------------|
| `candidate`  | proposed (harvested, or registered by a worker) | yes, marked `candidate`                   |
| `curated`    | reviewed and safe to reuse                      | yes, marked `curated`                     |
| `deprecated` | superseded or broken                            | no (only `get_helper include_deprecated`) |

`curate_helper {id, status, agent_id, reason}` moves a helper between states
and writes an audit event `helper/<id>/status_<status>`.

## Dedupe

Each helper with source has a `content_hash`: sha256 over the body with line
endings and trailing whitespace normalized. A unique partial index
(`helpers_content_hash`) means a body can exist only once. Registering a body
that is already there, under any path and in any state including
`deprecated`, returns `{ error, duplicate_of, status }` and never creates a
new row. Registering again at the same `(path, symbol)` with new content
updates that helper in place and resets it to `candidate`. A deprecated path
cannot be updated until someone curates it back.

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
4. calls `harvestHelpers`. The store registers each file as a `candidate`
   with `source_job_id` and `source_task_id`, and logs `helper/<job>/harvested`.
   Harvest never overwrites a curated helper's path.

Disable the sweep with `UNDERWRIGHT_HELPER_HARVEST=0`. To point it at another
checkout, set `UNDERWRIGHT_HELPER_HARVEST_REPO`. Agents can also call
`harvest_helpers` with `{path, content}` files directly.

Task-scoped workers get `search_context`, `get_helper` and `register_helper`.
A worker registration is always a `candidate` attributed to the worker's job.

## Codemode contract

Every helper has a stable id (`hlp-xxxxxxxx`) and a module specifier
`underwright:helper/<id>`, which `get_helper`, `register_helper`,
`list_helpers` and `search_context` all return. A future code-mode runtime
should resolve `import { x } from "underwright:helper/<id>"` by calling
`get_helper {id}` and evaluating `content` as a module of `language`. It
should import only `curated` helpers by default. A deprecated helper fails to
resolve, so a program that pins it breaks loudly instead of quietly running
stale code.
