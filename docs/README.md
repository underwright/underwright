# underwright docs

**The programmatic SDLC enabler for coding agents.** Agents that underwrite
their work.

Underwright is an MCP control plane that makes the SDLC programmatic for
*any* coding agents (Claude Code, Copilot, Codex, Devin, or your own): every
stage — intake, claims, work, review, validation, completion — is an API call
with a durable state transition. Shared tasks instead of scattered prompts,
claims instead of collisions, evidence instead of "looks done to me."

## Contents

- [Product requirements & vision](prd.md)
- [Whitepaper](underwright-whitepaper.md)
- [Process flow](process-flow.md)
- [Node daemon](node-daemon.md)
- [Node executors](node-executors.md)
- [Multi-harness](multi-harness.md)
- [Metewright capacity adapter](metewright-adapter.md)
- [TLS reverse proxy](tls-reverse-proxy.md)
- [GitHub webhook](webhook.md)
- [Glossary](glossary.md)
- [Engineering standards](engineering-standards.md)
- [Architecture decision records](adr/)

## Get started

```bash
npm install -g underwright
underwright init
```

See the [GitHub repository](https://github.com/underwright/underwright) for
the full README, agent rules, and development setup.
