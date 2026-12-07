# Control-plane HA (active/passive)

The shared HTTP control plane can run as a fenced active/passive pair across
**two separate hosts** over the Postgres store (`DATABASE_URL`). Leader
election is a Postgres-backed lease in `uw_cp_leader`; acquisition *is* the
election — there is no external consensus system. A standby that loses its
database connection cannot promote itself, and there is nothing to fail over
to while the store is unreachable, so the topology cannot false-promote.

Design properties (gh-266, #223, #271):

- **One writer.** The winner increments `generation` in the same transaction
  that begins serving. Serving connections run as a per-instance
  `uw_cp_<domain>_<instance>` role; `uw_fence_write`/`uw_fence_delete`
  triggers on every domain table resolve that role back to its member row
  (`role_name = current_user`) and verify the row still holds the lease —
  same domain, same instance, same epoch as the live generation, and
  `lease_expires_at` ahead of the database clock. A partitioned or demoted
  ex-leader fails that check inside the trigger and cannot commit. The
  database clock and the lease row are the only authority; no session
  settings, no client-side state.
- **Connection loss = leadership loss.** The heartbeat loop re-contends on
  every reconnect; leadership is never assumed retained.
- **Election needs no admin credential.** Each member runs its election pool
  as its own `uw_cp_<domain>_<instance>` role (password auth) with scoped
  grants on `uw_cp_leader` / `uw_cp_members` / `uw_ha_events`. The admin
  connection is provisioning only (`ha init`, migrations), so a standby can
  contend on any host that can reach the store — failover does not depend on
  an OAuth token service being reachable from the second host.
- **Only the leader serves.** Standbys answer `/ha/readiness` (503) and
  `/health`, and refuse everything else — `/mcp`, `/worker/mcp`, `/nodes/*`,
  dashboard, webhook — with a retryable `503` carrying `leader_url` in the
  body and the `x-underwright-leader` header.
- **The sweeper follows leadership.** Lease/node-job sweeps start on
  promotion and stop on demotion — standbys never sweep.
- **Nodes ride through failover.** The daemon's HaClient rotates through
  the credential's origin list and jumps to the advertised `leader_url`;
  sessions, claims and leases live in the shared store, so nothing
  re-enrolls.

## Topology

```
            postgres (shared store)
              ▲              ▲
              │ election     │ election      (member-role connections;
              │ fence check  │ fence check    admin only for ha init)
        ┌─────┴─────┐  ┌─────┴─────┐
        │ host A    │  │ host B    │      roles: uw_cp_prod_a, uw_cp_prod_b
        │ serve     │  │ serve     │      one shared password per domain
        │ leader ✓  │  │ standby   │
        └─────▲─────┘  └─────▲─────┘
              │              │   /ha/readiness on every member → leader_url
        ┌─────┴──────────────┴─────┐
        │ underwright proxy :8740  │  stable address for anything that
        └─────────────▲────────────┘  cannot speak HaClient
                      │
        nodes / agents / dashboard / webhooks
```

The proxy is optional and stateless. Node daemons should still use
`HaClient` (they can fail over without a proxy hop); the proxy exists for
human MCP configs, dashboards, and inbound webhooks, which need one stable
URL.

Keep the standby on a **different host** — same-host redundancy is pointless
against host failure (systemd covers process crashes with `Restart=`).

## Bootstrap

Run once, as the Postgres admin:

```bash
DATABASE_URL=postgres://admin@db/underwright \
UNDERWRIGHT_HA_PASSWORD=<shared-member-role-password> \
underwright ha init --domain prod \
  --instances a,b \
  --urls a=https://cp-a.example:8741,b=https://cp-b.example:8741
```

This creates `uw_cp_leader` / `uw_cp_members` / `uw_ha_events`, the
`uw_cp_<domain>_group` owner role, per-instance login roles
(`uw_cp_<domain>_<instance>`, e.g. `uw_cp_prod_a`) with the shared password,
and the fencing functions
and triggers on all non-`uw_%` tables. It also grants the connecting admin
role the group and member roles, hands every domain table to the group, and
sets default privileges so tables created later stay visible to the standby
and writable by the leader.

It is idempotent, but fence triggers are **not** automatic: rerun `ha init`
after any migration that adds tables, or the new tables are unfenced.

Rerun it as the same admin role. It creates the group and member roles, and
Postgres only lets the creating role (or one with ADMIN OPTION on it) change
their passwords; a different admin fails loudly rather than half-configuring.
The group also needs CREATE on the schema — `ha init` grants it, which a
superuser admin hides and a Lakebase CREATEROLE admin does not.

`ha init` no longer needs `ALTER ROLE … SET`. Fencing resolves the member
from `current_user` and checks the live lease, so nothing is stored per
connection and a reconnecting pool can never come back with a stale fence.

On Lakebase, mint the admin password with the OAuth bridge instead of
putting it in the URL:

```bash
export UW_PG_TOKEN_CMD='uw-pg-token <project> <profile>'
DATABASE_URL=postgres://<admin>@<host>/underwright underwright ha init ...
```

The OAuth bridge matters for provisioning connections only: `ha init` and
migrations run as the admin. Runtime pools — election and serving — connect
as the instance's own `uw_cp_<domain>_<instance>` role with the shared
`UNDERWRIGHT_HA_PASSWORD`, and a URL that carries a password bypasses the
bridge. A standby therefore needs no Databricks CLI, profile, or token
refresh to contend; **only a host that runs `ha init` or migrations needs a
working admin credential.**

On each member host:

```bash
DATABASE_URL=postgres://admin@db/underwright \
UNDERWRIGHT_HA_PASSWORD=<shared-member-role-password> \
UNDERWRIGHT_TOKEN=<admin-token> \
UNDERWRIGHT_HA_DOMAIN=prod UNDERWRIGHT_HA_INSTANCE=a \
UNDERWRIGHT_HA_ADVERTISE_URL=https://cp-a.example:8741 \
underwright serve --http 0.0.0.0:8741
```

(or flags: `--ha-domain prod --ha-instance a --ha-advertise URL`;
`--ha-ttl-ms` / `--ha-heartbeat-ms` tune the lease.)

For autostart, put the same variables in the unit's env file and install a
`serve` unit under its own name — `ha init` keeps the two hosts identical, so
nothing in the unit differs between leader and standby:

```bash
underwright service install serve --name underwright-standby \
  --http 0.0.0.0:8741 --environment-file /etc/underwright/standby.env
```

### The standby needs its own dependency tree

`serve` imports better-sqlite3 at startup even when the store is Postgres,
so the native addon must match the **standby host's** Node ABI. Do not copy
the leader's `node_modules`: the two hosts commonly run different Node
majors, and Node 22 (ABI 127) rejects an addon built for Node 24 (ABI 137).

Install on the standby host with its own Node, from the same commit/tag the
leader runs:

```bash
npm pack                       # on the build host, after `npm run build`
scp underwright-*.tgz standby:/tmp/
# on the standby
npm i -g /tmp/underwright-*.tgz
node -e "require('better-sqlite3')"   # ABI check: must exit 0
underwright --version
```

If the prebuilt binary is unavailable for that Node/architecture, `npm i -g`
falls back to `node-gyp`; the host then needs `python3`, `make`, and a C++
compiler before the window. Point the units at the installed CLI and give
the service a writable working directory (system units get it via
`ReadWritePaths`). `service install` pins the Node that ran it
(`process.execPath`) into `ExecStart`, so run the install with the host's
own `node` — on a box where `nvm` and `/usr/local/bin/node` differ, invoking
the install under the wrong one bakes that path into the unit:

```bash
mkdir -p /var/lib/underwright
CLI="$(npm root -g)/underwright/dist/cli.js"
underwright service install serve --system --name underwright-standby \
  --http 0.0.0.0:8741 --environment-file /etc/underwright/standby.env \
  --entrypoint "$CLI" --cwd /var/lib/underwright
underwright service install proxy --system \
  --listen 0.0.0.0:8740 \
  --upstream a=https://cp-a.example:8741 --upstream b=https://cp-b.example:8741 \
  --entrypoint "$CLI" --cwd /var/lib/underwright
```

A host that once ran a legacy, unfenced standby may still have a unit of that
name pointing at a local SQLite DB. Stop and disable it before installing the
fenced one (`systemctl disable --now <old-unit>`), and give the new unit its
own env file so the old `UNDERWRIGHT_DB` cannot leak in.

`DATABASE_URL` is used for provisioning and as the URL template (host,
database) the member-role URLs are derived from; the runtime election and
serving pools connect as this instance's `uw_cp_<domain>_<instance>` role,
so the
triggers fence it automatically when it loses leadership. Member roles share
`UNDERWRIGHT_HA_PASSWORD`; keep it distinct from the admin credential.

## Routing to the leader

- **Health checks / LB:** `GET /ha/readiness` → `200` only on the leader
  (`503` otherwise, with `leader_url`). Point a floating VIP, reverse proxy,
  or Tailscale service at whichever member answers 200.
- **Clients:** `HaClient` (used by `node run` and `node enroll`) accepts an
  ordered origin list, rotates on transport failure or a not-leader `503`,
  and prefers `leader_url` hints. `node enroll --url A --url B` persists the
  failover list into the credential; a standby's `503` response teaches the
  client the remaining members, so enrolling against one member is enough.
- **Everything else (proxy):** start the stateless proxy next to the pair
  when the client cannot speak `HaClient` — human MCP configs, the
  dashboard, inbound webhooks:

  ```bash
  underwright proxy --listen 0.0.0.0:8740 \
    --upstream a=https://cp-a.example:8741 \
    --upstream b=https://cp-b.example:8741
  ```

  To run it as a unit on the proxy host (yoga, `--system` if it should
  start before login; drop `--system` for a user unit on the leader host;
  `--run-as` needs that account to exist — omit it on a root-only host):

  ```bash
  underwright service install proxy --system --run-as underwright \
    --listen 0.0.0.0:8740 \
    --upstream a=https://cp-a.example:8741 \
    --upstream b=https://cp-b.example:8741
  ```

  It probes each member's `/ha/readiness` every few seconds, streams every
  request to the current leader (no buffering, so SSE and long-poll work),
  strips hop-by-hop headers, appends `x-forwarded-for`, and rewrites `host`.
  It holds no store credentials and does its own auth no favors — the
  upstream still authorizes.

  - `GET /ha/state` → `{leader, leader_id, leader_url, last_switch,
    upstreams:[{id,url,state,checked_at,detail}]}`.
  - No leader → `503` with `retry-after: 3`, `error: "no leader"`, the last
    known leader, and the full state body.
  - A leader that stops answering is not dropped on the first failed probe:
    only a standby's own `ready:false` disproves it. An unreachable probe is
    treated as transient so a two-second network blip does not move traffic.
  - Standbys can advertise `members` and `leader_url`; the proxy learns and
    probes them (cap 8), so enrolling the proxy with one member is enough.

  Workers on member hosts should keep using `UNDERWRIGHT_MCP_URL` pointing
  at the proxy if they must survive the member they run beside. Set
  `UNDERWRIGHT_PROXY_URL` and `node run` will use it for the worker MCP URL;
  absent that, it falls back to the `HaClient` origin it is already on.

  Anything that takes one `--url` can take the proxy: `underwright init
  --remote http://yoga:8740`, `underwright service install runner --url
  http://yoga:8740/mcp`, `uw-runner --url http://yoga:8740/mcp`, the
  dashboard, and GitHub webhooks (if the proxy is publicly reachable). None
  of them can fail over on their own; the proxy is the failover.

## Operating the pair

- **Policy is per host.** Loops read the policy on the leader from
  `UNDERWRIGHT_POLICY` or `underwright.policy.json` in the working directory,
  re-reading it per decision. Keep the two members' files identical, or a
  failover silently changes behavior (an absent file means `DEFAULT_POLICY`,
  everything off). Service sandboxes often hide `/root` (`ProtectHome=true`
  is not undone by `ReadWritePaths=/root`), so store the file somewhere the
  unit can read, e.g. `/etc/underwright/underwright.policy.json`, and point
  `UNDERWRIGHT_POLICY` at it.
- **Manual demote / graceful stop:** `systemctl stop underwright` (or
  `SIGTERM`) closes the listener and releases the lease in `onClose`, so the
  other member promotes on its next heartbeat without waiting out the TTL.
  Shutdown aborts in-flight requests — node polls hold for 25 s, which would
  otherwise outlive a short `TimeoutStopSec` and end in `SIGKILL` with the
  lease left to expire. A crash or `kill -9` cannot release, so that path
  waits for `ttl_ms`.
  `systemctl` (system scope) only sees units installed with `--system`; a
  leader installed by hand as a user unit under another name must be stopped
  in that scope — `systemctl --user list-units 'underwright*'`, then
  `systemctl --user stop <unit>`. `systemd --user` services survive logout
  only with linger enabled (`loginctl enable-linger <user>`). Stopping the
  wrong scope leaves the old writer running and `ha init` will refuse it.
  Never plan on both serving; the fence makes it harmless if they do, but
  clients still see errors.
- **Reclaim is manual.** Restarting the old leader does not take leadership
  back; it rejoins as a standby and stays there. Promote it by stopping the
  current leader (or by any explicit `ha` operation), then wait for the
  lease to expire.
- **Split-brain safety:** fencing is enforced in the database, not in the
  process. A paused leader whose container resumes can still read, but its
  first write fails the trigger's lease check.

## Failure behavior

| Event | Detection | Promotion bound |
|---|---|---|
| Leader process/host dies | lease `ttl_ms` expires | `ttl_ms + heartbeat_ms` worst case |
| Leader partitioned from DB | renew fails → demote to standby | next heartbeat tick |
| Standby partitioned from DB | no connection → cannot acquire | never promotes (correct) |
| Ex-leader rejoins | sees newer generation | stays standby; writes fenced |

During the gap, nodes and agents see `503` + `retry-after` or a transport
error and back off; their credentials and in-flight claims are unchanged.

## Failover drill

`test/ha.test.ts` and `test/ha-serve.test.ts` run the real drills when
`UNDERWRIGHT_TEST_DATABASE_URL` points at a scratch Postgres database
(admin-capable). `test/proxy.test.ts` needs no database:

```bash
npm run build
npx vitest run test/proxy.test.ts test/ha-client.test.ts
UNDERWRIGHT_TEST_DATABASE_URL=postgres://postgres@127.0.0.1/uw_ha_test \
  npx vitest run --no-file-parallelism test/ha.test.ts test/ha-serve.test.ts
```

`--no-file-parallelism` is required: `ha init` re-owns every table in the
schema, so two drill files migrating one database at once deadlock
(`tuple concurrently updated` / `deadlock detected`). Use a scratch database
nobody else is running against — a second `ha init` for a different domain on
the same database hits the same conflict, because both rewrite the same
tables.

Drill coverage:

- `ha.test.ts` — controller level: paused-leader kill, promotion within
  `ttl + 2×heartbeat + slack`, pre-failover rows intact, fenced writes from
  the demoted member rejected (including an expired lease while still
  `holder_id`), rejoin as standby, strictly increasing generations, single
  audit stream in `uw_ha_events`. Migration drills run `ha init` against a
  live schema: a populated store (rows preserved, every pre-existing table
  gains both triggers) and a store owned by a separate role with the admin
  holding membership and ADMIN OPTION (the Lakebase/`uw_owner` shape). The
  rollback drill runs the drop-triggers block from below against the scratch
  store and proves a non-member writer commits again afterwards.
- `ha-serve.test.ts` — process level: two real `serve --http` HA processes,
  `kill -9` on the leader, standby promotes and serves `/mcp` + `/nodes`
  within bound; the killed instance rejoins as standby and never splits
  brain; node traffic continues through the failover without re-enrollment.
  A second drill sends `SIGTERM` to the leader and asserts it exits `0`,
  logs `release`, and the standby takes the lease on its next heartbeat —
  not at `ttl_ms`. A third runs the documented `underwright ha init`
  command (bootstrap step above) against the scratch store and checks the
  member rows and advertised URLs it writes.
- `proxy.test.ts` — proxy level: method/path/header/body forwarding with
  `x-forwarded-for`, no-leader `503` + `retry-after`, following a standby's
  `leader_url` hint, switching after promotion, chunked streaming without
  buffering, a held long-poll and a 3 MB body, and `/ha/state` health rows.

## Rollback

Rolling back to a single-writer deploy does not need a restore:

1. Stop the standby (`systemctl stop underwright`) so only one process
   serves; verify `GET /ha/state` (if the proxy is up) or `/health` on the
   survivor.
2. Drop the fence triggers on each domain table. A non-HA deploy connects
   as a role that is not in `uw_cp_members`, and the trigger's `NOT FOUND`
   branch would reject every write, so this step is required:

   ```sql
   DO $$ DECLARE t record; BEGIN
     FOR t IN SELECT c.relname FROM pg_class c
              WHERE c.relkind IN ('r','p')
                AND c.relnamespace = current_schema()::regnamespace
                AND c.relname NOT LIKE 'uw\_%' LOOP
       EXECUTE format('DROP TRIGGER IF EXISTS uw_fence_write ON %I', t.relname);
       EXECUTE format('DROP TRIGGER IF EXISTS uw_fence_delete ON %I', t.relname);
     END LOOP;
   END $$;
   ```

   If the surviving leader is still running it can drop them itself: it is
   a member of `uw_cp_<domain>_group`, which owns the tables. `ha init` also
   grants the connecting admin role the group, so the old single-writer
   connection inherits access while the group still owns the tables. The
   fence functions are left unreferenced; dropping them is optional.

   Tables stay owned by `uw_cp_<domain>_group`. If you would rather hand
   them back, this is the whole recipe (rehearsed against the scratch pair):

   ```sql
   DO $$ DECLARE t record; BEGIN
     FOR t IN SELECT c.relname, c.relkind FROM pg_class c
              WHERE c.relnamespace = current_schema()::regnamespace
                AND c.relkind IN ('r','p','v','m','S')
                AND pg_get_userbyid(c.relowner) = 'uw_cp_<domain>_group' LOOP
       EXECUTE format('ALTER %s %I OWNER TO <admin role>',
                      CASE t.relkind WHEN 'S' THEN 'SEQUENCE' ELSE 'TABLE' END, t.relname);
     END LOOP;
   END $$;
   ```

   Re-run `ha init` when the pair comes back either way.
3. Leave `uw_cp_*` tables and roles in place. They are inert without the
   triggers and make the next `ha init` a no-op.

### Retiring a pre-HA standby credential

`ha init` fences writes by any role that is not in `uw_cp_members`, but it
does not touch privileges a legacy standby role already holds. Two things
survive and should be removed once the fenced pair is live:

- table grants (`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES …`) —
  harmless while every table carries a trigger, but
- **default privileges** — a migration that adds a table and skips the
  documented `ha init` re-run would hand that new, untriggered table DML
  rights for the legacy role. That is the unfenced writer the plan says
  must not exist.

Retire it per database where it holds grants (as the admin). First confirm
the legacy role owns nothing — `DROP OWNED` deletes anything it owns:

```sql
SELECT relname FROM pg_class
WHERE relowner = (SELECT oid FROM pg_roles WHERE rolname = '<legacy>');
-- must return no rows; if it does, transfer ownership first
SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = '<legacy>';
DROP OWNED BY "<legacy>";   -- revokes its grants and default ACL entries
DROP ROLE "<legacy>";
```

`DROP OWNED` is what makes `DROP ROLE` succeed: default-privilege entries
are dependencies on the role until revoked. Two sharp edges, learned live
on Lakebase:

- An admin that holds the role with ADMIN OPTION but not INHERIT gets
  `permission denied to drop objects` from `DROP OWNED`. Grant membership
  inheritable first:
  `GRANT "<legacy>" TO CURRENT_USER WITH INHERIT TRUE, SET TRUE`.
- Once `ha init` has handed tables to `uw_cp_<domain>_group`, their grants
  name the group as owner (`<legacy>=arwd/uw_cp_<domain>_group`). A
  `REVOKE` issued as the admin is a silent no-op; run it as the owner:
  `SET ROLE uw_cp_<domain>_group; REVOKE ALL ON <tables> FROM "<legacy>"; RESET ROLE;`
  then `DROP OWNED BY "<legacy>"; DROP ROLE "<legacy>";`.
