# Changelog

All packages (`@callwrit/core`, `@callwrit/sdk`, `@callwrit/mcp-gateway`, Python `callwrit`, Docker image) share one version. Until 1.0, minor versions may contain breaking changes; they are listed here.

## 0.2.0 (unreleased)

First published release. The project was called AgentGuard until November 2026.

### Features

- **Decision API (`/v1`)**: every proposed tool call gets ALLOW, REVIEW or BLOCK with reasons and a policy version. Deterministic, default deny, no LLM in the decision path.
- **Destination provenance**: an address that only appears in retrieved content is never allowed automatically, including across multi-agent hand-offs.
- **Bound approvals**: a human approves one exact call; approvals are single use and expire.
- **Decision tokens** (HMAC or Ed25519) that a tool can verify itself, online or offline.
- **Tamper-evident audit log**: hash-chained and verifiable in the UI.
- **Containment**: agent kill switch and per-session outbound budget.
- **SDKs** for TypeScript and Python without runtime dependencies, and an **MCP gateway** that guards an existing MCP server without code changes.
- **Policies as code** with templates and tests, and signed approval webhooks.

### Security

- Agent-bound API keys can only act as their own agent.
- `admin rotate-token-key <app>` invalidates all earlier decision tokens of an app.
- Demo sign-in is off by default in Docker and production builds.

### Known limits

- The approval UI has no real authentication yet (demo identities only): do not expose it on a shared network.
- The Docker image is built for `linux/amd64` only.
- PGlite stays on 0.5.x: 0.6 moves to PostgreSQL 19 and cannot open existing `.data/pglite` directories.
