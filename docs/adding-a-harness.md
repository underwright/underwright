# Adding a harness

One registry entry defines how a harness is launched, tiered, hinted, and
installed by the packaged installer. The maps that used to be edited by hand
are derived from `src/harness-registry.ts`:

| Derived value | Consumers |
|---|---|
| `HARNESS_BINARIES`, `NATIVE_ARGS`, `UNATTENDED`, `PROMPT_SEP`, `OMNI_HARNESSES` | `src/node-config.ts` (`probeHarnesses`, `validateConfig`) |
| `HARNESS_TIERS` | `src/dispatcher.ts` (`tierOf`) |
| `SEAT_REMEDIATION_HINTS` | `src/seat-states.ts` |
| `PACKAGED_INSTALL_HARNESSES` | `src/node-executors.ts` (`install-harness`) |
| `OMNIGENT_HARNESS_SUPPORT` | `src/runner.ts` (policy `harness_matrix.coverage` still overrides) |
| `PER_REQUEST_BILLING_HARNESSES` | attestation billing stamp |

Do not add a harness by editing those modules. A new id needs four touches:

1. One `HarnessDef` in `HARNESS_DEFS`.
2. One pass through `scripts/install-agents.sh` (the switches below).
3. One stub case in `scripts/validate/install-agents-headless-auth.sh`.
4. One `harnesses` entry on each host's `node-executors.json`.

`npm run build` and `npm run test:coverage` must stay green. `test/harness-registry.test.ts` pins the legacy argv, tiers, hints, and coverage so an existing id does not move unless that change is the task.

## Registry entry

```ts
{
  id: "example",
  binaries: ["example"],          // probe order; omit if this id is not launched
  nativeArgs: ["--yolo"],         // presence prefers the vendor CLI over omni
  unattended: {                   // validateConfig warns when a native entry lacks this
    ok: (args) => args.includes("--yolo"),
    hint: "--yolo",
  },
  tier: 1,                        // 0 free, 1 low, 2 high; omit to leave tierOf at 1
  seatHint: "run `example login` on a headless node",
  packaged: true,                 // install-harness may run install-agents.sh
}
```

Set `omni` only when omnigent has a driver and this id has no native argv.
Set `omniCoverage` only when changing `OMNIGENT_HARNESS_SUPPORT` is intentional;
otherwise leave it unset and the runner launches the raw CLI. Policy
`harness_matrix.coverage` remains the override for a deployment.

Set `billingIds` only for harnesses that bill per request with no plan window.
Set `seatId` or `packagedId` when the installer id differs from the launch id
(`agy` is packaged and hinted as `antigravity`). Set `promptSep` when the
prompt must not bind to a flag (`devin` uses `--`).

Leave existing `nativeArgs` and `tier` values alone.

Kilo stays without `binaries` and `nativeArgs` until its binary can be
inspected on a fleet host. Do not invent argv for it.

## install-agents.sh pass

Touch each of these, and nowhere else in the script, for the new id:

- `ALL_AGENTS` and the `--agents` list in `usage`
- `agent_label`
- `resolve_bin` (and `safe_version` if `--version` is unsafe)
- `install_agent` (official installer or the documented package command)
- `auth_agent` (`--device-auth` argv, and never print a secret)
- `verify_auth_agent` (a check that does not print tokens)
- `quota_agent`
- `print_sources`, plus the URL constants those lines use

`--device-auth` means no browser is required on this host. It is not a promise
that the vendor implements RFC 8628. If the vendor's headless path is an
environment variable, accept that the variable is set and do not echo its value.

## Validator stub

`scripts/validate/install-agents-headless-auth.sh` runs the script against
throwaway binaries. Add the new binary to the stub loop, assert the exact
`--device-auth` argv, and assert that a fixture secret in the environment is
absent from stdout and from the stub log. The script exits non-zero when any
case fails.

## Node config, per host

The control plane does not ship host paths. On each machine that should run
the harness:

```bash
underwright node config add harnesses example --exec example --yolo
underwright node config add installers example --exec packaged-install-agents
underwright node config attest --smoke --harness example
```

`node config init` / `probeHarnesses` writes `nativeArgs` when the binary is
on `PATH`. A hand-edited entry that drops the bypass flag is a warning from
`node config validate`, not a silent launch.

## Worked example: Genie Code CLI

Genie (`genie`, Databricks Genie Code CLI, issue #202) is the pattern. Unity
Gateway as a backend is out of scope; the fleet launches the local CLI.

Registry entry (`src/harness-registry.ts`):

- binaries: `genie`
- native argv: `exec --dangerously-bypass-approvals-and-sandbox` (decision 2026-12-22). `unattendedIssue` warns when a native `genie` entry is missing that flag. An `omni` executable is not warned.
- tier: `1` (Genie pay-as-you-go, same band as grok). Not in `HARNESS_TIERS` before this, so the number only makes the band explicit.
- seat hint: `databricks auth login --host <workspace-url> --profile <name> --use-device-code` on a headless node.
- packaged: yes. No `omni` name and no `omniCoverage` — absent coverage launches raw.

`scripts/install-agents.sh`:

- install: `https://github.com/databricks/genie-code-cli/releases/latest/download/install.sh`
- auth: the `databricks` binary, not `genie login`. `--device-auth` runs `databricks auth login --use-device-code`, and adds `--host $DATABRICKS_HOST --profile ${DATABRICKS_CONFIG_PROFILE:-DEFAULT}` when `DATABRICKS_HOST` is set.
- Genie does not accept a personal access token or a client secret. If `DATABRICKS_TOKEN` or `DATABRICKS_CLIENT_SECRET` is set, the script says so and does not print the value.
- verify: `databricks auth profiles`. Do not run `databricks auth env`; it prints access tokens.
- quota: Genie budgets doc. Usage is `system.billing.usage` with `usage_metadata.genie.surface = GENIE_CODE_CLI`.

Validator (`scripts/validate/install-agents-headless-auth.sh`):

- positive: stub log contains `databricks [auth] [login] [--use-device-code]`
- negative: `DATABRICKS_TOKEN=validator-secret-should-not-print` never appears in the script output or the stub log

Host entry:

```bash
underwright node config add harnesses genie \
  --exec genie exec --dangerously-bypass-approvals-and-sandbox
underwright node config add installers genie --exec packaged-install-agents
```

Muse and Cline are the same shape. Muse's native argv is `exec --yolo`.
Cline's is `--yolo` (`--auto-approve true` also satisfies the check). Both
are tier 1 and packaged. Kilo is packaged and has a seat hint, and still has
no native argv.
