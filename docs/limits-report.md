# Cross-project limits report (gh-273)

Status: **partial, node-side evidence only.** Snapshot taken 2026-12-03 by `claude@alandennis`.

## Scope and coverage

| board | port | covered here | how |
|---|---|---|---|
| underwright | :8741 | node-side | `~/.local/state/underwright/node` (node `node-d2203bfa…`, earlier `node-514e65d8…`) |
| aura (node-aura enrolled to :8742) | :8742 | node-side | `~/.local/state/underwright/node-aura` (node `node-454cf4b1…`) |
| kraftina, open-lakehouse-azure, partyline, omnigent | :8743–8746 | **not covered** | the worker token is scoped to :8741 and every other board returns 401; no shell on the board host |

Board-side signals need a read credential for each board: quota-exhausted markers, stuck jobs, store CONNECT_TIMEOUT logs, partyline bridge deconfliction, Windows node presence. The `audit-*` acceptance criteria for those boards stay open until someone with that access runs the audit (see "How to rerun").

## How to rerun

```sh
node scripts/limits-audit.mjs --self-test                 # classifier PASS/FAIL cases, exits non-zero on failure
node scripts/limits-audit.mjs [--since YYYY-MM-DD] [--json] <node-state-dir>...
```

The script is read-only and needs no board credentials. Run it on each host that has a node enrolled to a board, for example the Windows node once it is reachable. It counts failures by class and prints a first/last-seen date and an excerpt for each class.

## Raw numbers (all-time, per node state dir)

```
node (:8741)   2026-11-14 → 2026-12-03  polls=833,746 jobs=2,730 reauth401=232
  attempts total=2113 done=498 failed=1612
    505 invalid-task-params      11-14..11-14
    402 harness-argv             11-14..11-22   (codex `unknown option '--exec'`, devin `--print` vs PATH)
    156 local-allowlist-denied   11-22..12-02   (workspace aura4 / unapproved scripts)
    133 other                    11-12..12-02
    129 aborted                  11-14..12-01   (executor failed/outcome_unknown, aborted)
    108 harness-missing-dep      11-14..11-22   (AntigravityExecutor needs google-antigravity; spawn omni ENOENT)
     60 quota-exhausted          11-15..11-22   (Grok 402 balance, codex out of credits, claude 5-hour limit, devin daily quota)
     35 timeout                  11-16..12-03
     31 harness-launch           11-20..11-23   (omnigent: could not start session / runner tunnel rejection)
     28 auth                     11-14..12-01   (claude "Not logged in", worker credential denied)
     25 harness-noninteractive   11-15..11-15
node-aura (:8742)  2026-11-23 → 2026-12-03  polls=680,226 jobs=438 reauth401=153
  attempts total=182 done=133 failed=49   (19 timeout, 13 aborted, 7 quota, 5 missing-dep, 1 launch)
```

From 2026-11-25 onward, the :8741 node shows 31 failures (18 timeout, 8 other/script-denied, 4 aborted, 1 auth). The :8742 node polled 668k times and ran **0 jobs**.

## Limits ranked by impact

| # | limit | evidence | status | issue |
|---|---|---|---|---|
| 1 | **Node poll hot-spin on HTTP errors.** Error responses are logged as `empty` and re-polled with no backoff. | 442,555 polls on 11-24 (:8741) and 153,927 on 11-27 (:8742) against a normal 1k–13k/day. Back-to-back polls about 70 ms apart on 12-02. `node-run.ts` treats any reply without an `id` as an empty poll and `continue`s. | live, **new** | **#379** |
| 2 | **Control-plane wedge / store stalls.** Lakebase CONNECT_TIMEOUT storms. | Storm days line up with #1: store errors become 500s, #1 multiplies them into a request flood, and the server sheds them with 429 at 32 in-flight node requests. | live | #253, #274, #76 |
| 3 | **Harness quota / 5-hour limits counted as job failures.** | 67 quota-exhausted failures across Grok, codex, claude and devin. | live (all providers) | #248 (#191 closed) |
| 4 | **Jobs routed to nodes that refuse them.** | 156 `denied: … not configured/approved locally` failures; 148 of them were the same aura4 workspace re-leased to the same node. `nodeSpecAllowed` ignores the node-advertised `approved_workspace_ids`. | live, **new** | **#380** |
| 5 | **Aborted / outcome_unknown jobs.** | 142 across both nodes, last seen 12-01. | live | #350 (#192 closed) |
| 6 | **Harness argv/config drift.** | 402 argv failures (codex `--exec`, devin `--print`) and 108 missing-dependency failures, all before 11-22. None since then on these nodes. | mitigated here, still open fleet-wide | #358, #288 (closed), #247 (closed) |
| 7 | **Timeouts.** | 35 + 19, still occurring on 12-03. The board-side duration is needed to tell the 600 s cap regression (#332) apart from real hangs. | live, needs board data | #332 (closed). Reopen if durations are about 600 s. |
| 8 | **Omnigent session/auth launch failures.** | 31 `Could not start a session … Authentication required` and runner-tunnel rejections (11-20..11-23). | not recurring | #116, #362 |
| 9 | **Probe load.** | Not measurable from node state. | open | #300 |
| 10 | **Services not restarting after reboot; low-power node shaping.** | Not measurable from node state. | open | #278, #359 |
| 11 | **Windows node unreachable.** | **Not diagnosed.** This host has no Windows node state and no access to board node presence. The diagnosis needs the board `nodes` view (last_seen, session reauth) or `limits-audit.mjs` run on the Windows host. | open | needs board access |

Minor: `session.reauth 401` runs at about 12–16 per day per node (232 and 153 in total). That rate is consistent with session expiry, and no denial flood like #280 appears.

## Board audits still needed

For each of :8742–:8746, someone with board read access should collect:

- the count of quota-exhausted provider marks;
- failed and stuck (running past lease) jobs grouped by error;
- node presence (last_seen) and reauth rates;
- the server log's `node request rejected` and CONNECT_TIMEOUT frequency, bucketed by hour;
- for aura only, the partyline-bridge claim deconfliction outcomes.
