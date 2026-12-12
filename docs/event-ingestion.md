# Event ingestion: `underwright emit` and `POST /emit`

Canonical state transitions should come from the tool that performs them —
the validation wrapper, the deploy script, the CI job — not from an agent
remembering to report afterwards (gh-305). Underwright exposes one ingestion
surface for that, reachable three ways:

| Path | Who uses it |
|------|-------------|
| `underwright emit ACTION --task ID …` | deploy scripts, validation wrappers, stamping automation |
| `POST /emit` on the control plane (bearer `UNDERWRIGHT_TOKEN`) | GitHub Actions, external CI |
| `emit_event` MCP tool | agents with an admin MCP connection |

Every accepted emission writes one audit event (`events`, entity `task`) and one
canonical outbox event (`GET /events`, webhooks) in the same transaction.

Emission is for canonical transitions only. Narrative context (why, what was
tried, next steps) still belongs in artifacts (`post_artifact`). Payloads are
strict: unknown fields are rejected.

## Taxonomy

| Action | Outbox type | Payload fields |
|--------|-------------|----------------|
| `validation_started` | `task.validation_started` | `validation_command`, `result`, `evidence_url`, `evidence_id`, `commit_sha`, `note` (all optional) |
| `validation_passed` | `task.validation_passed` | same as above |
| `validation_failed` | `task.validation_failed` | same as above |
| `pr_opened` | `task.pr_opened` | `pr_number` (required), `commit_sha`, `pr_url`, `repo`, `note` |
| `pr_merged` | `task.pr_merged` | `pr_number` and `commit_sha` (both required), `pr_url`, `repo`, `note` |
| `blocked` | `task.blocked` | `reason`, `to_agent`, `note` |
| `unblocked` | `task.unblocked` | same as above |
| `handoff` | `task.handoff` | same as above |

These actions sit alongside the existing `claimed` / `released` / `completed`
lifecycle actions. Emitting `blocked` / `unblocked` records the transition as
an event. It does not change `tasks.status`: use `reopen_task` / `update_task`
for that.

### Referencing evidence

Validation events can point at an evidence record. Use `evidence_id` for an
`ev-…` id returned by `report_evidence` on the same task, and `evidence_url`
for an external link such as the CI run. The store checks `evidence_id`: a
missing record, or one that belongs to a different task, is refused with an
error and writes nothing. The id is then available on the audit event and on
the outbox payload, and it resolves through `get_evidence`.

## Idempotency

Pass `idempotency_key` in the body, the `Idempotency-Key` header, or with
`--key`. The first emission with a key writes the event. Any repeat of that key
is a **no-op success**: it returns `duplicate: true` and the original event,
and writes nothing, even when retries race. If a repeat carries a different
action or payload, the response also sets `payload_mismatch: true`. The
original event still stands. Without a key, every call is a new event.

Pick keys that are stable across retries of the *same* transition. For example,
`${run_id}-${run_attempt}-validation_passed` gives one event per CI attempt,
and `pr-${number}-merged` gives one event per merge no matter how many
workflows report it.

## CLI

```sh
# Local DB (UNDERWRIGHT_DB), e.g. inside a validation wrapper:
underwright emit validation_started --task gh-305 --key "$RUN-start" --command "npm test"
npm test && R=validation_passed || R=validation_failed
underwright emit "$R" --task gh-305 --key "$RUN-end" --command "npm test" \
  --result "$(tail -1 test.log)" --evidence-id ev-1a2b3c4d

# Remote control plane: --url or UNDERWRIGHT_URL (a …/mcp URL is accepted too)
UNDERWRIGHT_URL=https://uw.example.com UNDERWRIGHT_TOKEN=… \
  underwright emit pr_merged --task gh-305 --pr 631 --sha "$GIT_SHA" --key pr-631-merged
```

Flags: `--task` (default `$UNDERWRIGHT_TASK_ID`), `--actor` (default
`$UNDERWRIGHT_AGENT_ID`, then `cli`), `--key`, `--payload JSON`, `--command`,
`--result`, `--evidence-id`, `--evidence-url`, `--sha`, `--pr`, `--pr-url`,
`--repo`, `--reason`, `--to-agent`, `--note`. The command prints the JSON result
and exits 1 when the emission is refused.

## HTTP

```
POST /emit
Authorization: Bearer $UNDERWRIGHT_TOKEN
Content-Type: application/json

{"task_id":"gh-305","action":"validation_passed","actor":"github-actions",
 "idempotency_key":"9876-1-validation_passed",
 "payload":{"validation_command":"npm test","result":"passed",
            "evidence_url":"https://github.com/o/r/actions/runs/9876"}}
```

| Status | Meaning |
|--------|---------|
| 201 | new event recorded: `{event, duplicate:false}` |
| 200 | key already seen, nothing written: `{event, duplicate:true[, payload_mismatch]}` |
| 400 | invalid JSON, unknown action, bad payload, or a bad `evidence_id` |
| 401 | missing or wrong bearer token (node and worker scoped tokens are always refused) |
| 404 | unknown `task_id` |
| 413 | body larger than 64 KiB |

## Example: GitHub Actions workflow

This workflow resolves the board task from the branch name (`uw/gh-305`,
`feat/gh-305-…`) and emits validation and PR events. Store the control-plane
base URL in the `UNDERWRIGHT_URL` repository variable and the bearer token in
the `UNDERWRIGHT_TOKEN` secret.

```yaml
name: underwright-events
on:
  pull_request:
    types: [opened, reopened, synchronize, closed]

jobs:
  validate:
    runs-on: ubuntu-latest
    env:
      UW_URL: ${{ vars.UNDERWRIGHT_URL }}
      UW_TOKEN: ${{ secrets.UNDERWRIGHT_TOKEN }}
      RUN_URL: ${{ github.server_url }}/${{ github.repository }}/actions/runs/${{ github.run_id }}
    steps:
      - uses: actions/checkout@v4
      - name: Resolve board task
        run: |
          task=$(echo "${{ github.head_ref }}" | grep -oE 'gh-[0-9]+' | head -1)
          echo "UW_TASK=${task}" >> "$GITHUB_ENV"
      - name: Define emit helper
        run: |
          cat > /tmp/emit.sh <<'SH'
          # usage: emit ACTION IDEMPOTENCY_KEY PAYLOAD_JSON
          [ -n "$UW_TASK" ] || exit 0
          curl -fsS -X POST "$UW_URL/emit" \
            -H "Authorization: Bearer $UW_TOKEN" -H "Content-Type: application/json" \
            -d "$(jq -n --arg t "$UW_TASK" --arg a "$1" --arg k "$2" --argjson p "$3" \
                  '{task_id:$t, action:$a, actor:"github-actions", idempotency_key:$k, payload:$p}')"
          SH
          chmod +x /tmp/emit.sh

      - name: PR opened
        if: github.event.action == 'opened' || github.event.action == 'reopened'
        run: >
          /tmp/emit.sh pr_opened "pr-${{ github.event.number }}-opened-${{ github.run_id }}"
          '{"pr_number": ${{ github.event.number }}, "commit_sha": "${{ github.event.pull_request.head.sha }}",
            "pr_url": "${{ github.event.pull_request.html_url }}"}'

      - name: Validation started
        if: github.event.action != 'closed'
        run: >
          /tmp/emit.sh validation_started "${{ github.run_id }}-${{ github.run_attempt }}-validation_started"
          '{"validation_command": "npm ci && npm run build && npm test",
            "commit_sha": "${{ github.event.pull_request.head.sha }}", "evidence_url": "'"$RUN_URL"'"}'

      - name: Build and test
        id: test
        if: github.event.action != 'closed'
        run: npm ci && npm run build && npm test

      - name: Validation result
        if: always() && github.event.action != 'closed' && steps.test.outcome != 'skipped'
        run: |
          action=validation_failed; [ "${{ steps.test.outcome }}" = success ] && action=validation_passed
          /tmp/emit.sh "$action" "${{ github.run_id }}-${{ github.run_attempt }}-$action" \
            "{\"validation_command\": \"npm test\", \"result\": \"${{ steps.test.outcome }}\",
              \"commit_sha\": \"${{ github.event.pull_request.head.sha }}\", \"evidence_url\": \"$RUN_URL\"}"

      - name: PR merged
        if: github.event.action == 'closed' && github.event.pull_request.merged
        run: >
          /tmp/emit.sh pr_merged "pr-${{ github.event.number }}-merged"
          '{"pr_number": ${{ github.event.number }}, "commit_sha": "${{ github.event.pull_request.merge_commit_sha }}"}'
```

To link a validation event to an evidence record, report the evidence first.
Then put the returned `ev-…` id in `evidence_id`, either from a step that calls
the MCP `report_evidence` tool or from an agent that ran the suite.
