# Commercial split

Underwright is open-core. This repository is the open-source core
(Apache-2.0): everything needed to run the control plane self-hosted on a
single workspace. Commercial components live in the private
`underwright-pro` repository and consume this package as a dependency. If
you're building something that belongs in the paid tier, it does not go in
this repo.

## Tier roster (per ADR-0015)

**OSS — this repo, Apache-2.0:**

- Task registry, claims/leases, DoD engine
- MCP surface (stdio + HTTP)
- SQLite store and `PgStore` (PostgreSQL)
- Code index (tree-sitter symbol search)
- Dashboard
- GitHub adapter (issue/PR sync, webhook, evidence gating)
- Nodes/executors (node daemon fleet, pull-through dispatch)
- Policy/dispatch (templates, model routing, scheduling, quota gating)

**Pro — `underwright-pro`, private:**

- HA/failover control plane (gh-197)
- Hosted multi-repo control plane
- Org-wide agent coordination
- SSO/RBAC
- Managed fleet runners
- Fleet analytics
- Compliance/audit reporting

The concrete split — repo shape, feature-level (not code-location-level)
gating, the declared public surface (`exports` map: `.`, `./istore`,
`./schema`), and the version-skew policy — is decided in
[ADR-0015](docs/adr/0015-pro-oss-build-split.md). Notably `PgStore` stays
OSS: the premium boundary is features, not where a store class happens to
live.

The rule of thumb: what a single agent or small team needs to adopt and
trust the system is free; what an organization needs to run it at scale or
prove governance is paid.
