# ADR-0018: HA leader election — adopt Postgres primitives, build the thin lease + fence

Status: accepted · 2026-12-11 · gh-270 (implementation: underwright-pro, gh-266)

## Context

Control-plane HA (gh-197, gh-266) is Pro-tier scope per
[ADR-0005](0005-open-core-apache.md) and [ADR-0015](0015-pro-oss-build-split.md).
The user asked for an existing OSS package with a permissive license to be
used for leader election where one is viable. Net-new code is allowed only
where licenses or requirements force it.

Every candidate is judged against the same five criteria:

1. **Store fit.** It works over the store we already run (`PgStore` on
   self-hosted Postgres or Databricks Lakebase), and it works inside the
   customer UC/Lakebase perimeter for the Databricks App shape.
2. **Fencing correctness.** A deposed or partitioned ex-leader must be unable
   to *commit* writes. Losing the lock is not enough. This needs a monotonic
   token that the store checks on every write.
3. **No new infrastructure.** No extra stateful system per install. The
   deployment story is "one boring fragment" ([ADR-0011](0011-deployment-boundary.md)).
4. **License.** It must be permissive (MIT / Apache-2.0 / BSD). BUSL and other
   source-available licenses are rejected outright.
5. **Maintainer health.** The project must have recent releases and an active
   maintainer.

Two failure modes seen in the field shape criteria 1 and 2:

- Lakebase `CONNECT_TIMEOUT` flapping (2026-11-27) drops sessions
  frequently.
- Lakebase pooling does not guarantee that a session-level setting or
  session-scoped lock lives on the connection that later runs the write.

## Evaluation

| Candidate | License | Store fit | Write fencing | New infra | Health (npm, 2026-12) | Verdict |
|---|---|---|---|---|---|---|
| Postgres advisory locks (`pg_advisory_lock`) | PostgreSQL | ✅ already our store | ❌ session-scoped mutual exclusion only; no token that writes are checked against; released silently on pooled/flapping connections | none | n/a (core PG) | **Adopt as a building block** (serialise `ha init` / migrations), **not** as the election |
| pg-boss | MIT | ✅ Postgres | ❌ job-queue singleton/`singletonKey` semantics; no leader lease or write fence exposed | none | 12.41.0, active | Reject as election dependency |
| graphile-worker | MIT | ✅ Postgres | ❌ uses advisory/row locks internally for job claiming; no leader-election API, no fencing token | none | 0.18.1, active | Reject as election dependency |
| etcd (`etcd3` client) | Apache-2.0 / MIT | ❌ separate cluster; unreachable inside the Lakebase/UC perimeter | ✅ lease + revision fencing | **etcd cluster** | client 1.1.2, last publish 2026-04 | Reject (criteria 1, 3); revisit only for hosted multi-region Pro |
| ZooKeeper / Apache Helix | Apache-2.0 | ❌ | ✅ zxid / ephemeral znodes | **JVM ensemble** | — | Reject (criteria 1, 3) |
| NATS JetStream KV | Apache-2.0 | ❌ | ❌ TTL lease, no fencing token | **NATS cluster** | — | Reject |
| Kubernetes Lease / Karmada / OCM | Apache-2.0 | ❌ only on k8s | partial (resourceVersion) | **k8s API** | — | Reject; not a k8s-native product |
| HashiCorp Consul / Serf | **BUSL** | — | — | Consul cluster | — | **Rejected on license** |

Earlier rounds of this analysis are in the #270 issue comments (NATS, Helix,
etcd, OCM, ZooKeeper, Karmada). The table above consolidates them with the
Postgres-native candidates the issue names.

### Why the Postgres-native libraries do not meet the bar

pg-boss and graphile-worker are good libraries for the job that they solve,
which is exactly-once job claiming. Their locking guarantees that one worker
holds a *job*. It does not guarantee that only one *process* can write to the
store. If we adopt either one for election, we still have to build the fence.
The library would then add a dependency and a second schema with nothing in
return.

Raw advisory locks fail criterion 2 by themselves. The lock belongs to a
session. When that session dies or the pooler re-routes it, the lock is
released, and the old holder is not told before its next write. Nothing ties
the old holder's *writes* to the fact that it held the lock.

## Decision

**Build a thin Postgres lease + fence. Do not adopt an election library.**
The licenses did not force this. Every license-compatible candidate either
lacks write fencing or needs new infrastructure, and that forced it. The
built part is small, and it rests entirely on primitives we already ship:

- **Lease row.** One `uw_cp_leader` row per domain. A member acquires or
  renews it with a conditional `UPDATE` on the **database clock**
  (`clock_timestamp()`), never the host clock. Every acquisition increments
  a monotonic `generation`. That generation is the fencing token.
- **Fence in the store.** Serving connections run as a per-instance role.
  `BEFORE INSERT/UPDATE/DELETE` triggers on the domain tables resolve
  `current_user` to its member row. They reject the write unless that member
  is the current holder, its epoch equals the live `generation`, and the
  lease has not expired. The fence uses role identity, not a per-connection
  GUC. Pooled Lakebase connections cannot carry a GUC reliably, and an
  ex-leader can't spoof `current_user`.
- **Advisory locks are used only for serialising provisioning.** That covers
  `ha init`, trigger installation and migrations. This is the one place the
  session-scoped semantics are what we want.
- **Connection loss = leadership loss.** The heartbeat re-contends on every
  reconnect, and leadership is never assumed to be retained.

The arbiter and the state store are the same system. If the store is down, no
member can serve, so there is nothing to fail over to and no false
promotion. That holds only because no external consensus system is added.

## Consequences

- Election adds no new runtime dependency. The `postgres` driver already
  ships. No new schema owner, and nothing new to operate.
- We own about 200 lines of SQL and TypeScript for the lease and the fence in
  `underwright-pro`. That code must be covered by failover drill evidence
  (gh-266 acceptance) and by tests that assert a stale-epoch write raises
  `fenced:`.
- The SQLite / self-hosted single-process path is not affected. HA needs
  Postgres, and OSS stays single-process (ADR-0015).
- **Revisit triggers:**
  1. A Postgres-native library ships a leader lease with a write-fencing
     token.
  2. Hosted Pro goes multi-region, where etcd's revision fencing over WAN may
     beat a single-primary store.
  3. Lakebase gains native leader-lease support.
