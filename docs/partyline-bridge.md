# Partyline bridge (gh-165)

Some repos (Aura) are worked by two fleets: Partyline agents (claims on the
Partyline line) and underwright agents (claims on the board). The bridge
makes uw agents good line citizens on those repos, so the two fleets don't
work the same issue at once.

## Configuration

`underwright.policy.json`, under `dispatch`:

```json
"partyline_shared": ["auraa_0"],
"partyline": { "profile": "dev-eastus2", "sync_seconds": 60, "max_age_seconds": 300 }
```

`partyline_shared` lists workspace ids (`"*"` = all). Everything below
applies only to tasks whose repo resolves to one of those workspaces.

## What it does

1. **Claims snapshot.** `serve --http` refreshes a cached copy of
   `partyline --profile <profile> claims` every `sync_seconds` into the
   `partyline_snapshot` table. You can also refresh it by hand or from cron
   with `underwright partyline sync`, and inspect it with `underwright partyline status
   [--issue covasant/Aura#N]`. Set `UNDERWRIGHT_PARTYLINE_SYNC=0` to turn off
   the built-in timer. Under ADR-0013, `pollNodeJob` never calls the line. It
   reads only this snapshot.
2. **Dispatch skip.** Before forming a `launch-agent` job for a shared
   workspace, dispatch checks the snapshot for `issue:<owner>/<repo>#<n>`.
   An issue that another agent holds is skipped with reason `pl-claimed`
   (in the poll's `match.skipped`, in telemetry, and in the audit log with the
   holder; the audit entry is written at most once per 10 minutes per
   task/holder). A claim held by the node's own line id (`uw_<node>`) doesn't
   block. Dispatch **fails closed**. If the snapshot is missing or older than
   `max_age_seconds`, the skip reason is `pl-stale`. If the node doesn't
   advertise a ready partyline client, the skip reason is `pl-missing`.
3. **Prompt protocol.** The launch prompt for shared workspaces tells the
   agent to do these steps in order. First, `partyline register uw_<node>`.
   Then, `partyline claim-issue uw_<node> <owner>/<repo>
   issue:<owner>/<repo>#<n> --path src:<owner>/<repo>/<area>`, using `src:`
   claims, which don't depend on any one clone. Next, post `status`, then
   `done` or `blocked`. Last, release every claim it took. If the claim is
   refused, the agent posts a `blocked` artifact and releases the task.
4. **Node prerequisite.** The daemon checks for `partyline` on PATH and a
   `[dev-eastus2]` profile (with a host) in `~/.databrickscfg`. Set
   `UNDERWRIGHT_PARTYLINE_PROFILE` to use a different profile. When both are
   present, the daemon advertises the `partyline` feature token.
   `underwright node preflight` prints `partyline: ready|missing` next to
   harness readiness, and `--require-partyline` exits 1 when it's missing.

## Validation

```
npm run build
node scripts/validate/gh-165.mjs            # live: claims closed Aura #155 for ≤5 min, always releases
node scripts/validate/gh-165.mjs --offline  # no line I/O
```

Each check prints PASS/FAIL. The script exits 0 on pass, 1 on any failure, and
2 when it can't decide (dist/ isn't built, or partyline isn't ready).
