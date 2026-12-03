# Automation telemetry and alerting (gh-408)

This is the small, boring first iteration of "watch the watchers". It has three pieces:

1. **Producers** emit OTLP/HTTP JSON spans/events:
   - the control plane (`github_sync`, `dispatch.match`, `dispatcher.tick`) when `UNDERWRIGHT_TELEMETRY=otlp`;
   - node daemons (`node.heartbeat`, job execution, poll/session events) when the same environment is set;
   - cron/watch scripts through `underwright emit-automation-event`.
2. **`underwright otel-collector`** is a single-process OTLP receiver. It accepts `/v1/traces` and `/v1/metrics`, reduces automation spans and metrics to a local JSON state file, and exposes `/state` plus `/health`.
3. **`underwright automation-monitor`** runs outside the control-plane failure domain. It reads that state file or the collector `/state` URL, probes the control-plane `/health` endpoint itself, and posts critical alerts to an external webhook. It does not use the board, job queue, or agent inbox.

## Implementation note

The TypeScript telemetry backend emits standard OTLP/HTTP JSON directly behind the existing `Telemetry` interface. That keeps observability additive and exception-safe in automation paths. The interface is deliberately small; if the fleet later needs the full Node.js OpenTelemetry SDK (context propagation, instrumentation auto-loading, batching), it can replace this backend without changing call sites.

## Alert rules

| Rule | Fires when |
|---|---|
| `watch_silence` | no successful `watch` signal for 30 minutes |
| `sync_failure` | any `github_sync` error in the last 30 minutes |
| `node_heartbeat_absent` | a node's latest `node.heartbeat` is older than 30 seconds (2 × the 15-second daemon interval); no heartbeat telemetry at all is also critical |
| `health_endpoint` | the externally probed control-plane `/health` is non-200 or unreachable |

Repeated identical alerts are suppressed for 30 minutes. A recovery notification is posted when all rules clear.

## Deploy: collector

Choose a reliable host (minipc is the current candidate). Example user unit:

```ini
# ~/.config/systemd/user/underwright-otel-collector.service
[Unit]
Description=Underwright automation OTLP collector
After=network-online.target

[Service]
Type=simple
ExecStart=/home/alan/.nvm/versions/node/v24.18.0/bin/node \
  /home/alan/code/underwright/dist/cli.js otel-collector \
  --http 127.0.0.1:4318 \
  --state /home/alan/.local/state/underwright/automation-telemetry.json
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
```

Then:

```bash
systemctl --user daemon-reload
systemctl --user enable --now underwright-otel-collector
curl -fsS http://127.0.0.1:4318/health
```

Keep the collector on localhost or behind a private interface. If it is exposed beyond localhost, set `UNDERWRIGHT_OTLP_TOKEN` on the collector and producers; the OTLP exporter sends it as a bearer token.

## Deploy: producers

Control plane and node daemons:

```bash
UNDERWRIGHT_TELEMETRY=otlp
UNDERWRIGHT_OTLP_ENDPOINT=http://127.0.0.1:4318
# Optional when the collector has a token:
UNDERWRIGHT_OTLP_TOKEN=...
```

Put those in the service environment or an `EnvironmentFile`; do not commit tokens.

Watch timers and other cron-driven automation should emit one event at the end of each run. Example wrapper:

```bash
#!/bin/sh
export UNDERWRIGHT_OTLP_ENDPOINT=http://127.0.0.1:4318
if /path/to/uw-watch-pg.mjs; then
  underwright emit-automation-event --component watch --name watch.tick --status ok
else
  rc=$?
  underwright emit-automation-event --component watch --name watch.tick --status error --error "uw-watch exited $rc" || true
  exit $rc
fi
```

The emitter intentionally returns after the OTLP write is queued and flushed once; it does not depend on the control plane.

## Deploy: independent monitor

Run the monitor from cron or a systemd timer. Prefer a different host (using `--state-url`) or at least a service that does not depend on the control-plane store. Example cron:

```cron
*/5 * * * * UNDERWRIGHT_ALERT_WEBHOOK_URL=https://ntfy.sh/underwright-automation \
  /home/alan/.nvm/versions/node/v24.18.0/bin/node /home/alan/code/underwright/dist/cli.js automation-monitor \
  --state-url http://100.120.201.70:4318/state \
  --monitor-state /home/alan/.local/state/underwright/automation-monitor.json \
  --health-url http://100.120.201.70:8741/health >/tmp/underwright-automation-monitor.log 2>&1
```

The monitor exits `0` when healthy and `2` when a rule is firing, so cron mail/systemd failure capture is a second delivery path. For a dead-man switch, add `--heartbeat-url <healthchecks.io-style-ping>`; loss of the monitor itself then alerts externally.

Webhook payloads are JSON and include `event`, `severity`, `rules`, `violations`, `timestamp`, and a human-readable `text`/`content` field. ntfy, Slack incoming webhooks, Discord webhooks, or an email bridge can consume the POST.

## Validation

After building:

```bash
node scripts/validate-gh-408.mjs
```

The script starts a real local collector and webhook receiver. It checks:

- positive: fresh watch and node-heartbeat signals plus health 200 pass without posting an alert;
- negative: missing watch/node signals, an induced `github_sync` error, and health 500 deliver all four critical rules to the webhook.

For a real post-deploy induced-failure test, temporarily stop or pause the watch timer and confirm that a `watch_silence` webhook arrives within one monitor interval plus the 30-minute rule threshold. Restore the timer and confirm the recovery webhook.
