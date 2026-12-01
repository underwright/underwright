# Validation queue (gh-150)

Evidence an agent types into `report_evidence` is a claim. A **validation run**
is an observation: a node runner (not an agent, no LLM, no tokens) checks the
task branch out on a clean worktree, runs the task's validation spec, and
reports the exit code, ref, and commit. A green run completes the task. A red
run sends it back to the implementer.

Three concerns are kept apart: the implementer produces the work, the
validator executes the check mechanically, and the reviewer judges it
(`review` tasks).

## Validation spec (part of the Definition of Done)

The implementer writes the spec as part of the deliverable and attaches it with
the `set_validation` MCP tool (also on the worker surface):

```json
{
  "validator": "bash",
  "args": ["scripts/validate-gh-150.sh"],
  "cwd": ".",
  "ref": "uw/gh-150",
  "base_ref": "main",
  "timeout_seconds": 600
}
```

- `validator` is an **id** that the node operator approved in the node's
  `validators` config. The control plane only sends ids and arguments, never
  executables. This is the same rule as `run-script`.
- `ref` defaults to `uw/<task_id>`. `base_ref` defaults to the policy `base_ref` (`main`).
- Changing the spec marks every earlier verdict stale, so a verdict only counts
  for the spec it ran.

Non-code tasks can waive validation **explicitly**, and the waiver is audited:
`{"none": true, "reason": "docs only"}`. A missing spec is a refusal, not a
waiver. Task types listed in `require_types` cannot use a waiver.

### Exit-code contract

| exit | verdict | meaning |
|------|---------|---------|
| 0 | `pass` | the behaviour works |
| 1 | `fail` | the assertions failed (the expected red at baseline) |
| other, timeout, denial, missing metadata | `error` | harness/environment problem — never green |

If a runner reports `failed` together with exit 0, the run counts as `error`.

## Flow

1. The implementer calls `complete_task`. The usual DoD checks run first
   (`report_evidence` for every ac_id). If the task has an executable spec, it
   does **not** complete. It moves to `in_review`, the claim is released, and a
   `validate` node job is queued (`validation_job` in the response).
2. A node that is eligible under policy leases the job. It creates a detached
   worktree at the ref (local branch first, then `origin/<ref>` after a fetch),
   runs the validator, and finishes the job with
   `result_metadata.validation = {exit_code, timed_out, ref, commit, phase}`.
   The worktree is always removed afterwards.
3. The finish path is the only writer of `validation_runs`. It also attaches:
   a `note` artifact `validation <phase>: <verdict>` holding the output tail,
   and a `ci_check` evidence row attributed to `node:<node_id>`.
4. **Green verify** runs the normal completion as the implementer: DoD, unblock,
   rubric review. The task becomes `done`.
5. **Red verify** re-opens the task (`in_review` → `open`) and mails the
   implementer the verdict. If `on_fail` is `escalate`, or the task has reached
   `max_failures` failed verify runs, the validator instead posts a `blocked`
   artifact and mails `human`.
6. A red verify is not re-run automatically. The implementer fixes the code and
   calls `complete_task` again, which marks the old runs stale and queues a new
   job. A human can also call `run_validation` with `force: true`.

`run_validation` with `phase: "baseline"` runs the spec against `base_ref`. The
baseline must exit 1, meaning it is red because an assertion failed. If it
passes there, it tests nothing new. If it errors, the script is broken. Either
way the implementer is told.

## Policy (`underwright.policy.json`)

```json
"validation": {
  "enabled": true,
  "require_types": ["feature", "bug", "tdd"],
  "timeout_seconds": 900,
  "nodes": [],
  "exclude_harness_nodes": [],
  "on_fail": "requeue",
  "max_failures": 3,
  "base_ref": "main"
}
```

- When the `validation` block is absent, the feature is off and completion
  behaves exactly as it did before gh-150.
- `timeout_seconds` sets the run timeout. A spec's `timeout_seconds` can lower
  it but cannot raise it.
- `nodes`, when non-empty, lists the only node ids allowed to run validate jobs.
- `exclude_harness_nodes` makes a node ineligible if its attested inventory
  includes any of these installed harnesses. Use it to keep validation off
  agent hosts.
- Validate jobs go to the workspace given by `dispatch.workspaces[<repo>]` or
  `dispatch.default_workspace`.

## Node configuration

The node must allow the `validate` operation in its approved policy and must
list its validators in the local executor config:

```json
{
  "workspaces": {"underwright": "/home/user/code/underwright"},
  "validators": {"bash": {"executable": "bash"}, "node": {"executable": "node"}}
}
```

If `validators` is non-empty, the daemon advertises `validate` among its
supported operation kinds.

## Tools

| tool | purpose |
|------|---------|
| `set_validation` | attach/refine the spec (only the claimant may change it) |
| `run_validation` | queue a baseline or verify run (`force` re-runs a red verify) |
| `validation_runs` | node-recorded verdicts: phase, verdict, exit code, ref, commit |

`get_task` also returns `validation` and the five most recent `validation_runs`.

SQLite and Postgres implement this the same way: there is a `tasks.validation`
column and a `validation_runs` table (`VALIDATION_SCHEMA` in `src/schema.ts`).

## Post-deploy check

`node scripts/validate-gh-150.mjs` (after `npm run build`) runs the flow against
a throwaway store and a real git repo. It prints a PASS/FAIL line per case and
exits non-zero if any case fails. Positive cases: a green run completes the
task, and the executor reports the commit. Negative cases: a task without a spec
is refused, hand-typed PASS evidence does not complete the task, a red run
re-queues it, and a timeout is never green.
