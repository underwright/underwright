# Control-plane self-deploy and drift detection (gh-623)

Several underwright services on one host can share one deploy clone. On
alandesktop these are the `underwright-standby` HA leader and the
`underwright-aura-board` and `underwright-kraftina-board` boards. Each service
loads `dist/` only at startup, so a rebuild without a restart of **every**
service leaves stale code in memory. In December 2026 the boards ran Dec 9 code
for 3 days while the leader was on Dec 12.

`scripts/uw-self-deploy.mjs` closes this gap. `/health` reports the
`build_time` the process loaded. `dist/build-info.json` holds the stamp on
disk. The script compares the two.

| Mode | What it does |
|------|--------------|
| `deploy` (default) | Fetches the deploy branch, fast-forwards the clone and rebuilds. Then it restarts, in config order (leader first), each service whose `/health.build_time` differs from the disk stamp. After each restart it waits until `/health` reports the new stamp, then runs that service's validator before moving to the next service. |
| `check` | Read-only. Alerts if any service reports a different `build_time`, is unreachable, or if the deploy branch has commits the clone has not built. |

## No silent half-deploys

- **Failed build:** the previous `dist/` is restored and the checkout is reset
  to the last good commit. No service is restarted, and an alert is sent. The
  next run retries the same commit, and the duplicate alert is suppressed.
- **Failed restart, health or validator:** the rollout stops at that service
  and services later in the list keep the old build. The alert lists which
  services were restarted and which were not touched. The rollout stays halted
  for that stamp on later runs. To resume, push a fix (which produces a new
  stamp) or delete the `rollout:*` entry from `alerts.json` in the state
  directory.
- **Dirty clone or non-fast-forward divergence (#618):** nothing is pulled and
  an alert is sent.
- **Alert deduplication:** each condition alerts once per distinct message and
  clears once the condition is fixed.
- **Concurrent runs:** a lock directory in the state dir prevents them.

Every run prints one summary line, `self-deploy: <outcome>`, to stdout (the
journal under systemd) and to syslog tag `uw-self-deploy`.

## Config

The config file is `~/.config/underwright/self-deploy.json`. Override it with
`--config FILE` or `UW_SELF_DEPLOY_CONFIG`.

```json
{
  "repo": "~/code/underwright-deploy",
  "branch": "deploy/2026-12-05",
  "build": "npm ci --silent && npm run build --silent",
  "scope": "--user",
  "health_timeout_s": 90,
  "services": [
    { "unit": "underwright-standby.service", "health": "http://127.0.0.1:8741/health",
      "validate": "node scripts/validate-gh-611.mjs" },
    { "unit": "underwright-aura-board.service", "health": "http://127.0.0.1:8751/health" },
    { "unit": "underwright-kraftina-board.service", "health": "http://127.0.0.1:8761/health" }
  ]
}
```

- `branch`: omit it to follow the clone's upstream.
- `validate`: runs with `cwd` set to the repo and with `UW_UNIT`,
  `UW_HEALTH_URL` and `UW_BUILD_TIME` in its environment. Use the repo's
  `scripts/validate-*.mjs` convention. A non-zero exit halts the rollout.
- Alerts: if `alert_command` is set, it runs as a shell command with
  `UW_ALERT_KEY`, `UW_ALERT_TITLE` and `UW_ALERT_BODY` set. Otherwise, when
  `UNDERWRIGHT_MCP_URL` is set, alerts go to the board via
  `underwright call send_message` to `human`. Otherwise they are only logged.
- Other environment variables: `SYSTEMCTL` sets the systemctl binary,
  `UW_SELF_DEPLOY_STATE` sets the state dir (default
  `~/.local/state/underwright-self-deploy`), and `UW_NO_LOGGER=1` turns off
  syslog output.
- Exit codes: `0` means converged or no drift, `1` means a failure or a drift
  alert, `2` means a config error.

## Install as a timer

Run the script from a **separate** checkout or a copy, not from the deploy
clone it manages. This keeps the clone's own updates from changing the script
mid-run.

`~/.config/systemd/user/uw-self-deploy.service`:

```ini
[Unit]
Description=underwright control-plane self-deploy (gh-623)

[Service]
Type=oneshot
EnvironmentFile=-%h/.config/underwright/underwright.env
ExecStart=/usr/bin/node %h/.local/bin/uw-self-deploy.mjs deploy
```

`~/.config/systemd/user/uw-self-deploy.timer`:

```ini
[Unit]
Description=underwright self-deploy every 5 minutes

[Timer]
OnBootSec=2min
OnUnitActiveSec=5min

[Install]
WantedBy=timers.target
```

```sh
install -m755 scripts/uw-self-deploy.mjs ~/.local/bin/
systemctl --user daemon-reload && systemctl --user enable --now uw-self-deploy.timer
```

With the 5-minute timer, a new deploy-branch commit or a stale service is
deployed or alerted within about 10 minutes. If you want drift detection only,
without automatic restarts, set `ExecStart` to `... uw-self-deploy.mjs check`.

## Validate

```sh
node scripts/validate-self-deploy.mjs
```

The validator is self-contained: it needs only git and Node 18+, with no
systemd and no network. It uses a fixture with a bare origin, a fake systemctl,
three fake `/health` services and a stub build. It covers:

- Positive cases: leader-first rollout with every service validated, and
  `deploy` healing drift.
- Negative cases: a no-op rerun, `check` alerting when the clone is behind the
  branch (the watcher is not running), `check` naming a board that is stale in
  memory, a failed build leaving every service on the old build with a single
  alert, and a failed leader validator halting the rollout before the boards
  and keeping it halted on the next run.

Each case prints PASS or FAIL. The script exits non-zero if any case fails.
