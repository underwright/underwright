# Customizing prompts and workflow

Underwright keeps its prompts and its delivery workflow as data (gh-117).
The shipped defaults reproduce the stock behavior. You override them with
files and policy, so there is no code to fork. With no overrides, nothing changes.

## Prompts

Every prompt-shaped string lives in `prompts/*.md`, behind the
`PromptProvider` interface in `src/prompts.ts`. Code asks for a prompt by
**name** and **version** and never contains the text.

| Name | Version | Variables | Used for |
| --- | --- | --- | --- |
| `launch` | 1 | `agent_id`, `host`, `task_id`, `job_id` | Launch prompt handed to an agent harness (`buildLaunchSpec`) |
| `launch-resume` | 1 | `resume` | Appended to the launch prompt on re-dispatch after a blocker cleared |
| `groom-task` | 1 | `subject_id`, `subject_title`, `reason`, `estimate`, `ac_ids`, `suggested`, `runbook` | Description of a producer-created groom task |
| `groom-escalation` | 1 | `title`, `subjects`, `groom_task_id`, `reason`, `subject_ids` | Human-mailbox message for an undecidable groom item |

A prompt file starts with front matter:

```markdown
---
name: launch
version: 1
vars: [agent_id, host, task_id, job_id]
description: Fleet launch prompt.
---
You are {{agent_id}} on {{host}}. ...
```

Only the `vars` you declare are substituted. Other `{{...}}` tokens are left
as they are. Rendering refuses a declared var that has no value, so a prompt is
never sent with a gap in it.

### Overriding a prompt

1. Copy the shipped file (for example `node_modules/underwright/prompts/launch.md`)
   into a directory of your own, such as `./uw-prompts/launch.md`.
2. Edit the body. Keep `name` and `version` unchanged.
3. Point Underwright at the directory. Use either of these:
   - policy: `"prompts": { "dir": "uw-prompts" }` (a string or an array; relative paths resolve against the working directory), or
   - env: `UNDERWRIGHT_PROMPTS_DIR=/path/a:/path/b`.

Override directories are searched before the shipped `prompts/` directory, and
the first file matching name **and** version wins. The `version` is the
placeholder contract between the code and the template. When a release changes
a prompt's variables, it bumps the version. Your old override then stops
matching and the new shipped default is used, so a stale template is never
rendered with the wrong variables. To pick the change up, compare your file
with the new shipped one and bump your copy.

Restart `serve` after editing overrides. The provider loads once per process.

### Other backends

A prompt registry such as MLflow, a UC volume or an HTTP service can implement
`PromptProvider` (`getPrompt`, `getTemplate`, `list`) and be installed at
startup with `setPromptProvider(provider)`.

### Not prompts

The mailbox assignment line `your next task: <id>` is a wire protocol that the
sweeper and agent loops parse (`NEXT_TASK_PREFIX`). It is not a prompt and is
not overridable. Per-repo rubric text is already policy data
(`rubrics.<repo>.prompt`).

## Workflow

`lifecycle.workflow` in `underwright.policy.json` declares the phases a task
moves through, the exit gate on each phase, and the allowed status
transitions. Code in `src/workflow.ts` reads the definition. When the block is
absent, the shipped default applies:

```json
{
  "lifecycle": {
    "workflow": {
      "phases": [
        { "id": "groom", "skip_types": ["review", "groom", "triage", "retro"], "gates": ["dor"] },
        { "id": "claim" },
        { "id": "implement" },
        { "id": "review" },
        { "id": "verify" },
        { "id": "done" }
      ],
      "transitions": { "*": ["*"] }
    }
  }
}
```

### Phases

- `id`: the phase name.
- `applies_to`: task types that pass through the phase. When omitted, all types do (`"*"` also works).
- `skip_types`: task types that skip the phase. Checked after `applies_to`.
- `gates`: named exit checks. Known gates:
  - `dor`: on the `groom` phase, a groom task cannot complete while a subject it blocks fails the Definition of Ready (policy `dor`).

The code reads these settings in the following places:

| Setting | Effect |
| --- | --- |
| `groom` phase present plus `applies_to`/`skip_types` | Which task types the groom producer grooms (`needsGroom`). Remove the phase to turn grooming off. The legacy per-type switch `lifecycle.pipelines.<type>.groom` still takes precedence. |
| `groom` phase `gates` includes `dor` | Whether `complete_task` on a groom task enforces the DoR exit gate. |
| `transitions` | Which moves `set_task_status` accepts (both SQLite and Postgres stores). |

Some checks are not configurable, because they are core invariants. Evidence
for every `ac_id`, the Definition of Done (`dod` and `enforcement`), lease
ownership and the undelivered-work guard on `in_review` all still apply.

### Transitions

`transitions` maps a from-status to the statuses it may move to. Statuses are
`open`, `claimed`, `in_review`, `done` and `blocked`. `"*"` is a wildcard on
either side, and a same-status write is always allowed. Example: a `done`
task may only be reopened, and every other move is free:

```json
"transitions": { "open": ["*"], "claimed": ["*"], "in_review": ["*"], "blocked": ["*"], "done": ["open"] }
```

### Validation

`loadPolicy` validates the block. Unknown gates, duplicate phase ids and
malformed transitions fail at load and name the policy file.
`node scripts/validate-gh-117.mjs` checks a deployed build end to end.
