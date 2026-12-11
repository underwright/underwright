## Underwright: a control plane for agentic software development

Underwright is an open-source [MCP](https://modelcontextprotocol.io) server that coordinates
coding agents (Claude Code, Codex, Copilot, Devin, or your own) on the same repo. It gives
them shared tasks instead of scattered prompts, claims instead of collisions, and
evidence-gated completion instead of "looks done to me." It is not another coding agent. It
is the coordination layer above them.

**What it does**

- **Work registry:** tasks with ownership, acceptance criteria and a spec reference, synced from GitHub issues
- **Claims and leases:** one agent holds a task at a time, and stale claims can be reclaimed
- **Evidence gate:** a task cannot close until every acceptance criterion has attached test, CI or review evidence
- **Artifacts and helper index:** specs, designs and handoffs are posted to the task, and reusable code is found before it gets rewritten
- **Job queue and audit log:** slow builds and tests run asynchronously, and every mutation is recorded

**Quickstart**

```bash
npm i -g underwright
underwright init      # AGENTS.md, .mcp.json, policy, triage task
underwright serve     # MCP over stdio. Use --http host:port for a shared server
```

**Repositories**

| Repo | What it is |
|---|---|
| [underwright](https://github.com/underwright/underwright) | The control plane: MCP server, CLI, dashboard, dispatcher |
| [metewright](https://github.com/underwright/metewright) | Capacity intelligence for agent fleets: which seat is usable now and when quota resets |

**Links:** [Docs](https://underwright.github.io/underwright/) ·
[npm](https://www.npmjs.com/package/underwright) ·
[Container](https://github.com/underwright/underwright/pkgs/container/underwright) ·
[Contributing](https://github.com/underwright/underwright/blob/main/CONTRIBUTING.md) ·
[Security](https://github.com/underwright/underwright/security/policy). Report vulnerabilities
privately through [GitHub Security Advisories](https://github.com/underwright/underwright/security/advisories/new),
not in public issues.
