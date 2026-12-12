# Process flow — the default pipeline and how to change it

Audience: humans running or extending the system. This doc describes the
**default pipeline**: the stages every work item moves through, the gate at
the exit of each stage, and the policy knobs that change the behavior. When
reality and this doc disagree, reality wins — update the doc.

Stage status legend: ✅ built · 🟡 partial · 📐 designed/tracked, not built

## The pipeline at a glance

```
issue → sync → triage → [design] → ready → dispatch → work → verify
       │                                                              │
       └────────── DoR gate ──────┘              DoD gate              ▼
                                                          review → PR → PR-eval → merge → close
                                                          (indep. harness)  (CI+rubrics) (automerge)
```

Groom is a pipeline phase whose work is produced on a cadence; watch
(failure recovery) runs *alongside* the pipeline, not inside it — see "Alongside loops" below.

## Stage by stage

### 1. Issue intake — GitHub is the source of truth ✅

Work begins as a GitHub issue. `underwright github sync --repo owner/name`
(or the repo webhook) mirrors it onto the board as a `gh-<n>` task.
`create_task` is reserved for board-internal bookkeeping (reviews, probes).
An agent that discovers unfiled work files an issue first — the board is
coordination state, never a second backlog.

*Customize:* which repos feed a board (one board per repo today;
multi-board federation is gh-22/task-b7dac0d3). Webhook wiring:
`docs/webhook.md`.

### 2. Groom — DoR gate is the phase exit ✅ (gh-84)

Before a task can be claimed it must carry `type`, `estimate`, and
`ac_ids` — enforced at `claim_task` (policy `dor`: `require_type`,
`require_ac_ids`, `require_estimate`, `require_description`).

Grooming is a lifecycle phase worked as ordinary tasks (`src/groom.ts`).
The cadence producer — a gh-64 `schedule` entry with action `groom` —
enqueues a `type: groom` task (estimate S, so model routing picks the
light tier) for each **untriaged** open task, each open task **untouched**
`stale_days`, and each **blocked** task past `blocked_reeval_hours`. The
groom task is added to its subject's `blocked_by`, so the subject is
unclaimable while it is in groom. The groom task's description is the
runbook: auto-triage (type/estimate/ac_ids from title, body, labels and the
AC checklist), dedupe flagging, stale reclamation, blocked re-evaluation,
split proposals, and a `review` decision artifact.

A groom worker may `update_task` the DoR fields of its subjects (the tasks
it blocks) without claiming them — audited as `subject_updated` (gh-154).
`complete_task` on a groom task is refused while any subject still fails the
DoR: that is the phase exit gate. Undecidable items are not rubber-stamped:
the groomer posts a `blocked` artifact and releases; the next producer
firing forwards it to `escalate_to` with lettered options (A ready / B close /
C split / D leave blocked) and the subject stays unclaimable until a human
decides.

```json
"lifecycle": {
  "pipelines": { "docs": { "groom": false } },
  "groom": { "stale_days": 14, "blocked_reeval_hours": 24, "max_per_run": 10, "escalate_to": "human" }
},
"schedule": [{ "name": "groom", "interval": "1h", "action": { "type": "groom", "to": "triage" } }]
```

*Customize:* `policy.dor` toggles which fields the gate requires (without a
`dor` block the exit gate uses type + ac_ids + estimate);
`lifecycle.pipelines.<type>.groom` turns the stage on/off per type (default
on, off for review/groom/triage/retro); `lifecycle.enabled: false` turns the
exit gate off; action `{"mode":"report"}` keeps the producer report-only.

### 3. Design — pipeline-required for heavy work ✅

The lifecycle state machine (`policy.lifecycle`, `src/lifecycle.ts`) maps
SDLC phases onto task statuses with per-type `pipelines`. By default,
`architecture` requires a design artifact and any task estimated `L`
forces the design phase (`design_estimates`). Bugs require reproduction
evidence; docs skip verification entirely.

*Customize:* `policy.lifecycle.pipelines` per task type — add/remove
`design`, `review`, `verify`, `reproduction` requirements;
`design_estimates` controls which sizes force design.

### 3b. Review — a pipeline stage, spawned on completion ✅ (gh-90)

Finishing a task, either via `complete_task` or delivery into `in_review` by
a dispatch job, spawns a linked `type: review` task (`review_of: <task>`).
The spawn always shares the transaction that finishes the task: the
completion transaction on `complete_task`, or the job-receipt transaction on
delivery. Postgres takes the `task_dependencies` lock before any row lock on
both paths, plus a lock on the subject row. If the spawn fails, the whole
delivery rolls back and the job stays `running`. The daemon's normal
redelivery then retries it, so the review stage is never lost. The audit
log records `review_spawned` (or `review_spawn_failed`) with `review_kind`. Rules (`completionReview` in
`src/policy.ts`):

- The stage is on when the policy has a `lifecycle` block with
  `enabled !== false`. A repo rubric with `review.auto` (gh-155) still opts
  its repo in when the stage is off.
- Process tasks never spawn a review: `review`, `groom`, `triage`, `retro`
  and `deploy`.
- The kind is `design` for `architecture`/`design` work and `code` for
  everything else.
- The stage is idempotent: one review per (task, `review_kind`). Any existing
  review of that kind satisfies it, whether manual or spawned, open or done.
  Retries and reopen/recomplete cycles do not double-spawn. A gh-543
  stale-head respawn is a separate mechanism.
- Harness separation: when `dispatcher.review.require_different_harness` is
  set (the default), the review never routes to the implementer's harness
  family. This holds for mailbox dispatch (`chooseReviewer`) and for
  pull-through node dispatch (`reviewAvoidHarnesses`). Families fold aliases:
  `claude-code`/`claude-sdk` → `claude`, `command-code` → `cmdc`,
  `antigravity` → `agy`.

```json
"lifecycle": {
  "enabled": true,
  "pipelines": { "docs": { "review": false }, "spike": { "review_kind": "design" } }
}
```

*Customize:* `lifecycle.pipelines.<type>.review` (`true`/`false`) and
`.review_kind` (`code`/`design`), with `pipelines.default` as the fallback.
Set `lifecycle.enabled: false` to turn the stage off.

### 4. Dispatch — who gets the work ✅

`policy.dispatcher` (`enabled`, `max_tasks_per_agent`, `idle_minutes`,
review rules) assigns tasks to agents on completion/release. Model-complexity
routing (`policy.model_routing`) maps task signals → light/standard/heavy
tier → concrete model per harness, passed via `omni --model` or harness
flags. `policy.watch` gates the budget (`max_inflight`,
`max_agent_jobs_per_day`, `budget_usd_per_day`) and names the per-account
seat roster (`codex_seats`, generically `seats` per harness). On a
quota-classified failure the control plane marks the dead seat
(`provider_quota` key `provider:seat`), failovers the job onto the next
untried seat, and only marks the whole provider exhausted when the roster
is spent (gh-191) — a dead seat must not read as a dead provider.

*Customize:* `dispatcher`, `model_routing.rules/models`, `watch` budget +
seat fields, `harness_matrix` (which agent runs which backend; omnigent
coverage table decides `omni run` vs raw CLI).

#### Node execution — pull-through dispatch ✅ (gh-126)

Nodes are pullers, not push targets. The daemon's lifecycle on every host:

```mermaid
sequenceDiagram
  autonumber
  participant D as Node daemon
  participant S as Control plane :8741
  participant B as Board / store
  participant H as Harness (omni / CLI)

  Note over D,S: Enrollment — once per credential
  D->>S: POST /nodes/enroll (name, --allow-insecure)
  S-->>D: enrollment id + compare code
  Note over S: operator approves on the board
  D->>S: POST /nodes/redeem
  S-->>D: node credential (~/.local/state/underwright/node)

  Note over D,B: Session — re-auth on expiry/401, never exits (gh-110)
  D->>S: POST /nodes/v1/session
  S-->>D: session_id + expiry
  D->>S: PUT /nodes/v1/capabilities (vendors, slots, quota state)
  loop every 15 s
    D->>S: POST /nodes/v1/heartbeat (active_job_id, phase)
  end
  loop every 60 s
    D->>S: PUT /nodes/v1/capabilities (version++)
  end

  loop per concurrency slot — staggered starts
    D->>S: POST /nodes/v1/poll { held_job_ids, wait: 25s }
    alt pre-queued job for this node
      S-->>D: job { id, lease_token, spec }
    else eligible tasks × node capability — pull-through match
      S->>B: open + DoR + blockers done vs vendors / slots / quota / policy
      S-->>D: formed job (task + vendor + model + prompt)
    else nothing eligible
      S-->>D: hold until wait_seconds, then empty
    end

    opt job returned
      D->>S: POST /nodes/v1/jobs/{id}/worker - scoped worker credential
      D->>H: spawn executor with the job spec
      loop while executing — lease timer
        D->>S: POST /nodes/v1/jobs/{id}/renew (lease_token)
      end
      H-->>D: outcome (done | failed, result, metadata)
      D->>S: POST /nodes/v1/jobs/{id}/finish
      S->>B: job closed - task status, evidence, dependents unblocked, next match
      S-->>D: finish receipt
    end
  end

  Note over D: crash or restart replays journal — outcome_unknown never auto-replays
```

The poll handler runs the match — there is no separate producer daemon:

```
/nodes/v1/poll → 1. pre-queued job for this node? → return it
                 2. else eligible_tasks × node capability → form job → return
                 3. else long-poll wait, re-evaluate on wake
```

The **match** runs at pull time inside `leaseNodeJob` against the polling
node's live state — attested vendors, free slot, per-harness quota, node
policy allowlist. Eligible tasks are `open` + DoR fields (estimate, ACs) +
no unfinished blockers + no active claim + no live node job. The job spec
emitted carries **task + vendor + concrete model + prompt** — tier resolved
from `model_routing` rules (type/estimate/min-ac/review-kind → tier, then
`models[harness][tier]`), flag from `model_routing.flags` and applied
node-side — which is both the dispatch decision and the usage-attribution
key (gh-61). Empty polls return `match` metadata explaining starvation
(eligible count + skip reasons: `no_workspace`, `blocked_deps`, `live_job`,
`no_harness`) instead of bare empty.

Placement is policy-driven, not hard-coded: `dispatch` in
`underwright.policy.json` carries `workspaces` (repo slug → workspace_id,
task repo parsed from `spec_ref`), `default_workspace`, and `harness_order`
preference. `submit_node_task`/`submit_job` remain valid producers —
pre-queued jobs are always leased first.

Workspace ids are logical fleet capabilities, not local directory names.
Every `dispatch.workspaces` value must be present in at least one approved
node's `policy.workspace_ids`, and that node's `node-executors.json` must
resolve the same id to a clone of the project. Local paths may differ by
machine, but the id and project meaning must not. When adding or renaming a
workspace, align the central dispatch mapping, node policies, and executor
configs together; otherwise pull-through dispatch skips otherwise ready work
as `no_workspace`. Use empty-poll `match.skipped` metadata as the operational
validation signal.

### 5. Work — claim, context, build ✅

The agent claims (lease, not flag — renews, expires, gets reclaimed),
calls `search_context` before building, coordinates through task artifacts,
and implements on a `feat/*` branch or worktree (AGENTS.md git hygiene).

*Customize:* lease lengths, `ownership.paths` scoping, node policies for
remote execution (workspaces/repositories/op kinds per node).

### 6. Verify — DoD evidence gate ✅

`complete_task` refuses without `report_evidence` citing every `ac_id`.
Policy `dod` defines required evidence kinds per type (`enforcement` mode
controls warn vs refuse).

*Customize:* `policy.dod` per-type evidence lists, `enforcement` level.

### 7. Review — independent harness 🟡

Completed work gets reviewed by a *different* harness family
(`policy.dispatcher.review`: `require_different_harness`,
`prefer_stronger`). Review tasks exist and the family-separation bug is
fixed (gh-68) — but spawning them on completion is manual today.
Auto-spawn as a pipeline stage: gh-90.

### 8. PR — agent raises the pull request ✅

The worker opens a PR on its feature branch (`gh pr create`), links it via
`pr-link` evidence, and the PR ⇄ review gate wires status back to the
task (gh-2). Clustering (one PR for N related tasks, one CI run) is gh-85.

### 9. PR evaluation — CI + rubrics 🟡

CI status rolls up onto the task via check suites (GitHub App evidence
packs). Rubric evaluation — per-type quality criteria scored against the
diff before merge — is designed but blocked today: gh-89 (supersedes
task-3507c835).

*Customize (when built):* `policy.rubrics` per type, same override pattern
as `lifecycle.pipelines`.

### 10. Merge — auto-merge gate ✅

`autoMergePR` merges a green PR when the repo opts in via
`policy.automerge` (per-repo bool/list/rule map), posting `automerge`
evidence. Conflict → `automerge_conflict` event, task stays open.
Target branch today is `main` (trunk-based flow — no `develop`).

*Customize:* `policy.automerge` per repo; rubric gate adds a second
condition when gh-89 lands.

### 11. Close & retro ✅

`github sync`/`github status` close the linked issue on done (with
evidence-gate comment), post status comments + digests
(`policy.github_status`: `status_comments`, `digest_hours`, `repo`).
`sdlc.retro`/`sdlc.grooming` run the ceremonies (`policy.sdlc`).

## Alongside loops (not pipeline stages)

| Loop | Cadence | Job |
|---|---|---|
| watch (`uw-watch.mjs`) | 10 min | failure classification → budget gate → produce agent jobs → GitHub mirror |
| sweeper (in `serve`) | 60 s | reclaim dead leases, reassign idle dispatch messages |
| daily (`uw-daily.mjs`) | 09:00 | inbox digest to human + build/validation jobs |
| groom producer (gh-84) | `schedule[]` | enqueues `type: groom` tasks (triage, dedupe, stale, blocked re-eval, split proposals); escalates undecidable items |
| monitor (task-b39fd401 📐) | cadence | blockage detection + graduated intervention |

## Runtime units

| Unit | Role |
|---|---|
| `underwright` | control plane: MCP `:8741/mcp`, board `:8741/board`, webhook, in-process sweeper, GitHub status loop |
| `underwright-runner` | pulls queued agent jobs, spawns `omni run`/raw CLI, renews lease, posts result |
| `underwright-node` | session → capability attest (60s) → heartbeat (15s) → per-slot long-poll `/nodes/v1/poll`; executes matched jobs |
| `underwright-watch.timer` / `underwright-daily.timer` | the alongside loops above |

## Customization reference — the whole policy surface

| Stage | Policy key | What it controls |
|---|---|---|
| Triage/DoR | `dor` | required fields before claimable; groom phase exit gate |
| Design/verify | `lifecycle` | enabled, `design_estimates`, per-type `pipelines` |
| Completion/DoD | `dod` + `enforcement` | evidence kinds per type; warn vs refuse |
| Dispatch | `dispatcher` | enabled, agent caps, idle timeout, review independence |
| Model pick | `model_routing` | tier rules, tier→model per harness, flag per CLI |
| Harness pick | `harness_matrix` | agent→backend, omnigent coverage |
| Budget | `watch` | inflight cap, daily job cap, USD cap, codex seats, unblock rules |
| Merge | `automerge` | per-repo opt-in |
| Intake labels | `github_labels` | per-repo label→field map (sp→estimate, P→priority, cluster:→cluster, type labels); `*` fallback, defaults cover the Aura conventions |
| Status mirror | `github_status` | issue comments, digest cadence |
| Ceremonies | `sdlc` | retro days, grooming interval/staleness |
| Rubrics 📐 | `rubrics` (gh-89) | per-type quality criteria at PR stage |
| Review stage | `lifecycle.pipelines.<type>.review` / `.review_kind`, `dispatcher.review` | auto-spawned review per completion, kind, family separation |
| Groom | `lifecycle.groom`, `lifecycle.pipelines.<type>.groom`, `schedule[]` action `groom` | staleness windows, per-type stage, cadence |
| Nodes | node policy per device | op kinds, workspace_ids, repository_ids |

## Anti-patterns this flow assumes

- Never silently stop: blocked → `blocked` artifact + human message + release.
- No duplicate dispatch: producer checks live job per task; sweeper reclaims
  dead leases only.
- Human intervention clears skips: watch skip-list releases on `update_task` only.
- LLM only on judgment: classification/failover/dispatch are deterministic
  SQL+regex.

## Multi-repo convention

One board per repo (project), not per checkout. Multiple clones of the same
repo are fine for epic-level work segregation — each gets its own branch,
`workspace_id` in node-executors, and `cwd` in agent jobs — but they share
the project's single board and GH issue stream.
