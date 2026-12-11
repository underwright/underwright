# Host boot autostart (WSL fleet hosts)

gh-156: the control plane must come back after a host reboot without a human
opening a terminal. On WSL2 hosts the units are systemd **user** services with
`Linger=yes` — they auto-start once the WSL VM boots. The missing link is
getting the distro booted at Windows logon.

## Mechanism (alandennis, 2026-12-11)

A per-user **Run key** boots the distro at every Windows logon; linger then
starts the units — no Scheduled Task, no elevation needed, no stored creds:

```
HKCU\Software\Microsoft\Windows\CurrentVersion\Run
  UnderwrightWSLBoot = C:\Windows\System32\wsl.exe -d Ubuntu -u alan -e /bin/true
```

`schtasks.exe /create` from WSL interop is denied (restricted token), so the
Run key is the portable mechanism. Apply on a new host:

```bash
/mnt/c/Windows/System32/reg.exe add \
  "HKCU\Software\Microsoft\Windows\CurrentVersion\Run" \
  /v "UnderwrightWSLBoot" /t REG_SZ \
  /d "C:\\Windows\\System32\\wsl.exe -d <DISTRO> -u <USER> -e /bin/true" /f
```

Get `<DISTRO>` from `wsl.exe -l -v` (alandennis: `Ubuntu`; do NOT use
`Ubuntu-24.04`/`docker-desktop`). Verify: `reg.exe query .../Run /v
UnderwrightWSLBoot`, then `wsl.exe -d <DISTRO> -u <USER> -e /bin/true` exits 0.

## Liveness: dead producers must not go unnoticed

The original issue's `underwright-watch.service` era is gone; the current
producer surfaces are the serve-internal scheduler (`schedule` policy
entries), github sync, and node daemons. Coverage now:

- **`node-health` schedule entry** (policy `schedule`, 1h → `human` mailbox):
  pages whenever an approved node goes unhealthy/silent. NOTE: nodes that are
  chronically offline (e.g. minipc) will page hourly until their node record
  is retired — that noise is the signal working; retire stale nodes rather
  than muting it.
- **`dead_config` detection** (gh-588): scheduler start warns + audits any
  cadence-shaped policy block with nothing behind it.
- **Starvation monitor** (`startStarvationMonitor`): pages human on
  work-waiting-nothing-dispatching; #521 adds self-remediation.
- **HA standby**: control-plane death is covered by leader failover
  (`/ha/readiness`, lease holder); a standby that observes a dead leader
  takes over rather than paging.

## End-to-end verification (per host)

After a cold Windows reboot, without opening a WSL terminal:

1. `systemctl --user is-active underwright-control-plane.service
   underwright-node.service underwright-recovery-node.service
   underwright-node-aura.service` → all `active`.
2. `list_nodes` shows the host's nodes `online`, `polling`.
3. `schedule_firings` has fresh rows (groom-cadence / node-health within
   their intervals).

Related: gh-582 (stale daemon.lock on reboot — pid recycling crash-loop,
fixed separately), gh-583 (credential schema forward-compat).
