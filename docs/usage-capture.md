# Usage capture (gh-404)

Token/cost usage flows: harness output → executor capture → `NodeResult.metadata.usage`
→ `finish_job`/`finishNodeJob` → `result_metadata.usage` → board normalization
(`usage.ts`) → `task_usage` rollup. This document is the harness capability
matrix and the query cookbook.

## Harness usage-surface matrix

| harness | capture path | status |
|---|---|---|
| claude | `--output-format json` **auto-injected** for native executables named `claude`; final result envelope parsed for `usage` + `modelUsage` (cache read/create, per-model cost) | **captured** |
| codex (native) | `exec --json` JSONL `token_count` events — **shape confirmed** (2026-11 session rollouts: `total_token_usage` with input/output/cached/cache-write). Extraction is live; injection is NOT automatic because `--json` is exec-subcommand-specific and argv shapes vary. Opt in: add `--json` to the harness args in `node-executors.json` — extraction then fires with no further change | extraction ready, opt-in |
| omnigent-backed (any harness via `omni run`) | session locator parsed from output, usage-only read `GET {server}/v1/sessions/{id}?include_usage=true&include_items=false&include_liveness=false&refresh_state=false` — requires `--server` in the harness args | **captured when `--server` configured** |
| grok | no known structured usage surface | gap — never fabricated |
| cursor (`agent`) | no confirmed usage surface | gap |
| copilot | no confirmed usage surface | gap |
| devin | API-side usage exists but not in CLI stdout | gap — follow-up: Devin API usage poll |
| kimi / agy / pi / opencode / cmdc / goose / qwen / acp | unverified | gap — needs per-harness probe |

Rules: harnesses without a usage surface carry **no** `usage` key — zeros are
never fabricated. A job whose omnigent usage read fails records
`omnigent_session` plus `omnigent_usage_error` instead.

## Querying cost per issue

Rollups are engine-agnostic (same code on SQLite and PG). Per task:

```
task_usage MCP tool: { "task_id": "gh-404" }
→ { jobs_with_usage, input_tokens, output_tokens, total_tokens,
    cost_usd, models, cache_read_input_tokens, cache_creation_input_tokens }
```

CLI/SQL for one `gh-N` issue (jobs carry `task_id`):

```sql
SELECT j.task_id,
       COUNT(*) AS jobs,
       SUM(json_extract(jm.value, '$.input_tokens'))  -- conceptual; prefer the
       ...                                             -- task_usage tool, which
FROM jobs j ...                                         -- is engine-agnostic
```

In practice use the MCP `task_usage` tool per task, or script over tasks:

```
underwright board --json | jq -r '.[].id' | while read t; do
  echo "$t $(uw-mcp task_usage "{\"task_id\":\"$t\"}")"
done
```

## What is NOT here (by design)

No pricing catalog, no cost-aware dispatch, no prediction/calibration — those
consumers are gh-61 / task-6c902a20. Provider/omnigent-derived cost is used
when present; nothing is estimated locally.

## Validation

```
node scripts/validate-gh-404.mjs
```

Positive: capture → metadata → finish → rollup lights up with matching totals.
Negative: plain-text harness carries no usage; normalization never fabricates.
