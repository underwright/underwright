# ADR-0015: Pro vs OSS build split — separate repo, feature-level gating, declared public surface

Status: accepted · 2026-11-21 · gh-198

## Context

gh-197 (control-plane HA/failover) is Pro-tier scope per
[ADR-0005](0005-open-core-apache.md), but no pro artifact existed to put it
in. [COMMERCIAL.md](../../COMMERCIAL.md) already names a private
`underwright-pro` repository consuming this package as a dependency; the
repo, its build, and the enforceable module boundary did not exist. Three
questions were open: repo shape (separate repo vs monorepo), where the
code-level boundary runs (PgStore already ships in the OSS package), and
how the two artifacts stay in sync.

## Decision

**Repo shape: separate private repo `underwright/underwright-pro`.** It
consumes the published npm package `underwright` (Apache-2.0) as a
dependency and layers pro modules on top. No monorepo. This follows
ADR-0005 ("repo private until announcement") and keeps the licenses,
release cadences, and CI secrets cleanly separated. Revisit only if shared
churn between the repos becomes the dominant cost — measured as pro PRs
that must land OSS-side first exceeding half of pro PRs for two
consecutive months.

**Split granularity: feature-level (license/config gating), not
code-location-level.** `PgStore` (`src/pstore.ts`) stays in the OSS
package. ADR-0002 made Postgres the hosted backend of the OSS `IStore`
port, ADR-0014 makes multi-database portability an OSS goal, and the
whitepaper names the PgStore→Lakebase path as the OSS abstraction's hosted
story. A single store class is not the premium value; extracting it would
break those decisions and self-hosted Postgres users, to gate nothing an
organization actually pays for. The OSS repo contains no license-gating
code at all; gating lives entirely in the pro repo.

**Tier roster.**

- OSS (this repo, Apache-2.0): task registry, claims/leases, DoD engine,
  MCP surface (stdio + HTTP), SQLite store, `PgStore`, code index,
  dashboard, GitHub adapter, nodes/executors, policy/dispatch, the
  `CapacityProvider` seam + built-in `local` provider (`./capacity`
  export, gh-574), the seat-observation persistence port
  (`seat_states`/`observation_keys` via `./istore`), and the
  `ServeDeps.extraRoutes` plugin surface.
- Pro (`underwright-pro`, private): HA/failover (gh-197), hosted
  multi-repo control plane, org-wide agent coordination, SSO/RBAC,
  managed fleet runners, fleet analytics, compliance/audit reporting,
  the Metewright capacity-plane provider + `/v1/observations` ship
  endpoint (gh-574 — quota-window-aware dispatch is org-scale fleet
  management, not single-workspace adoption).

**Module boundary, enforced in CI.** The OSS package's public surface is
declared in `package.json` `exports`: `.` (server factory + runtime:
`createServer`, `openStore`, `serve`, `serveHttp`), `./istore` (the store
port and its types), `./schema` (shared schema/types), `./capacity`
(the `CapacityProvider` registry: `registerCapacityProvider`,
`registerJobFailureReporter`, `resolveCapacityProvider`,
`localCapacityProvider`, plus the pure provider-construction toolkit —
`parseMs`, `freshness`, `provenance`, `latestSeat`, `windowsFor`,
`allocationLeaseFor`, `localQuotaOverlay`, `mergeObservedQuota`,
`coarseAvailability`, `asState`, `matchesIdentity`), `./seats` (seat-key
normalization shared with `seatKeyOfEnv` — added by gh-574's amendment
below). The pro repo may
import only those entrypoints — never deep `underwright/dist/...` paths —
and its CI runs dependency-cruiser with a forbidden rule for any
`underwright` import outside the declared exports. This repo's CI keeps
running dependency-cruiser (layering) and the contract test; the boundary
doc is this ADR plus [COMMERCIAL.md](../../COMMERCIAL.md). If pro work
genuinely needs a new hook, the change lands OSS-side first as a public
export, with an amendment note here — never as a deep-import workaround.

**Amendment 2026-12-02 (gh-279):** added `./node` to the declared surface —
`node-run.js` exposes `runNode` and the `ExecutorConfig.applyUpdate` /
`UpdatePlan` types. It is the injection seam for pro's remote node-update
feature: OSS ships the `update` job kind, policy gate, and receipt/restart
mechanics as an interface whose stub fails cleanly when no updater is
injected; the updater itself (install, pin/rollback, fleet rollout) is pro
code, per the stubs-only rule.

**Amendment 2026-12-27 (underwright-pro#10): platform packs.** Pro is one
product with one license system; platform support is an adapter pack, not a
fork or a second lifecycle engine. The tiers are:

- OSS core: unchanged by this amendment.
- Generic Pro (`underwright-pro`): the vendor-neutral Pro roster above, the
  license gate, and the platform-pack contracts (identity, execution,
  artifacts, governance, evaluation, deployment, usage).
- Databricks pack (`underwright-pro-databricks`): the first pack, separately
  packaged and deployed as a Databricks App, entitled by `databricks-pack`.
- Fabric pack: a possible later pack behind the same contracts. Only the
  `fabric-pack` entitlement name is reserved.

Generic Pro names no platform service, and one pack's entitlement never enables
another. All gating stays in the pro repo. This supersedes the line in gh-654
that read this ADR as placing the entitlement gate in the OSS tree: gh-654's
Databricks Jobs backend and UC Volumes store are parts of the Databricks pack.
Where the OSS server lacks a hook a pack needs, the hook lands here first as a
vendor-neutral public export. The full feature roster is
`docs/product-taxonomy.md` in the pro repo.

**Build/CI and version skew.** Pro build = `npm ci` on the pinned OSS
package + pro modules (`tsc`). The pro repo pins an exact `underwright`
version and bumps it at least weekly; its CI builds against both the
pinned version and latest OSS release. An OSS breaking change requires a
major version bump and a green pro CI run against it before the OSS
release is published. Pro releases are tagged independently (`vX.Y.Z`);
a pro release never ships against an unpinned OSS version.

## Consequences

- gh-197 unblocks: its implementation target is the pro artifact, and its
  Postgres/HA substrate (PgStore, IStore) is already OSS-public.
- OSS consumers gain a stable, declared API surface (`exports` map);
  deep imports into `dist/` were never supported and are now blocked at
  resolution time.
- Two repos can drift: the weekly pin bump plus the min/max CI matrix is
  the ratchet; the revisit trigger above is the escape hatch.
- Anything that smells like license-gating in this repo should fail review:
  it belongs in `underwright-pro`.
