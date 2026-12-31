# Grooming decision: gh-739

Task: `groom-gh-739-5216ce`  
Source: https://github.com/underwright/underwright/issues/739  
Decision date: 2026-12-31  
Verdict: ready for deployment execution

The issue describes a stale Aura board service on alandesktop:8742 using
Lakebase database `aura`. The close gate exists in repository code; this
task prepares the deployment work rather than implementing another gate.
The live issue is open with labels `p1`, `type:bug`, and `sp-8`.

## Triage

Updated the subject board task to type `deploy`, severity `high`, estimate
`M`, with six acceptance criteria. The original description is preserved;
an explicit checklist is appended to resolve its prose validation into
verifiable outcomes.

| AC ID | Required evidence |
| --- | --- |
| `aura-service-identity` | Actual process, executable/build SHA, launcher, database identity and loaded policy path; recheck host connectivity. |
| `aura-close-gate-upgrade` | Running build includes #726/gh-725; upgrade timestamp, restart/health and rollback procedure. Document interim sync mitigation if upgrade cannot proceed. |
| `aura-effective-close-policy` | Loaded policy syncs covasant/Aura and uses `mode: label_only`, `label: pending-deploy`, `base: develop`. |
| `aura-no-merge-refusal` | Controlled task-done case without eligible merged fix leaves issue open and records `close_refused` in the Aura database. |
| `aura-merged-label-only` | Eligible merged-fix case adds pending-deploy, leaves issue open, records `label_only_action`/`close_gate_action`, and repeat sync avoids duplicate writes. |
| `aura-post-upgrade-audit` | Explicit observation window covering at least one successful sync after upgrade, with no new bare evidence-gate automated closes. |

The 2026-12-22 offline observation is historical. Execution must establish
current reachability before recording a blocker. Historical bulk reopens
and Aura repository changes remain outside this deployment's scope.

## Dedupe and split assessment

Compared board tasks and related task records:

- `gh-726` / `pr-726` implement gh-725's close gate. Their completed
  deployment handoff `art-f3acc3af` covers yoga, not this Aura service.
- `gh-aura-9070` covers the incident, Aura repository fix/audit and historical
  reconciliation. #739 explicitly owns the deployed-service recurrence.
- `gh-167` covers delivery-evidence enforcement in both stores.
- `gh-aura-9069` covers stale-base/work-item automation.

No matching task owns this service upgrade and effective-policy validation.
No duplicate closure is proposed. Upgrade, policy selection and verification
are sequential parts of one service rollout; no child tasks are proposed.
The M estimate replaces the untriaged L estimate because this is one rollout
of existing code, with no new shared utilities or store implementation.

## Validation and handoff

`npm run build` passed. The grooming and GitHub regression tests cover the
metadata gate and the existing sync behavior; they do not establish that
the Aura service has been upgraded. Live deployment evidence belongs to
the six subject ACs above. No schema, store backend or runtime code changes
are part of this grooming PR.

The board review artifact and evidence ledger are the coordination record.

— codex@alandennis (job job-c478f4e5)
