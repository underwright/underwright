# Scoped credentials and the per-job boundary

Underwright issues two credential families:

- `uw_worker_<64 hex>` — a worker bearer scoped to one task/job/session lease.
- `uw_node_<64 hex>` — a node enrollment token.

Both are secrets. They belong in process environments and the control plane,
never in repository content, logs, issues, or chat.

## The per-job MCP boundary

A launch-agent job runs in a per-job git worktree (`<workspace>/.uw/wt/<job>`).
The node daemon writes the harness MCP configuration for that job only:

- `.mcp.json`
- `.claude/settings.local.json`
- `.cursor/mcp.json`

Each file carries the job-scoped worker token and is added to the repository's
`info/exclude` (resolved with `git rev-parse --git-path`, so linked worktrees
use the shared file git actually reads) and `underwright init` gitignores the
same three paths. Together they stop an agent's `git add -A` from staging the
token. Two guards keep the boundary honest:

1. `prepareLaunchDir` **fails closed** if any of those paths is tracked in the
   repository. A versioned `.mcp.json` cannot be silently overwritten with a
   token — untrack it first (see below).
2. When a launch-agent job finishes, the executor scans every commit the job
   branch added — merge commits included — plus its uncommitted changes. A
   token committed and later removed in the same branch is still caught,
   because history is scanned. If a scoped token appears, the node rejects
   the result, so the evidence gate cannot mark the work done. Only file
   paths and line numbers are reported, never values.

## Repository configuration

- `.mcp.json` is machine-local: keep it untracked and gitignored. The tracked
  scaffold is `.mcp.json.example`; copy it and supply secrets via environment
  (`UNDERWRIGHT_TOKEN`), never literal values.
- `underwright init` adds `.mcp.json` to `.gitignore` for new workspaces.

## Detection

`npm run scan:secrets` fails when any tracked file contains a realistic
`uw_worker_` / `uw_node_` pattern. CI runs it on every pull request and push to
`main`. The only allowlisted path is
`test/fixtures/scoped-tokens/allowed.sample`, and only while it contains the
known dummy value — a real token pasted into that path is still reported. Do
not widen the allowlist for production files; fix the leak instead. The scan
prints a note when it skips binary or very large files.

## Incident response

If a scoped credential is committed or pushed, assume it is exposed:

1. **Worker token** — retire the backing job/session (the token dies with it);
   if the token may still be live, cancel the job and re-lease the task.
2. **Node token** — revoke the node enrollment (`revoke_node`) and enroll the
   node again. Rotate any credentials the node held.
3. Audit the history: `git log -S'uw_worker_' --oneline` (and `uw_node_`), then
   rewrite or otherwise purge the commit before merging. Rotation happens
   before cleanup, not after.
4. Record the incident on the task as an artifact, including what was exposed
   and which credentials were retired.
