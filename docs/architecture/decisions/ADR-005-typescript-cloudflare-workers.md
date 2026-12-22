# ADR-005: Implement the server as a TypeScript Cloudflare Worker

- **Status:** Accepted
- **Date:** 2026-12-22
- **Supersedes:** The Node.js/Docker runtime and deployment model in the MVP 0.1 architecture (2026-12-17), and the interim Python Workers direction recorded in the README and handoff document (not previously an ADR)
- **Amends:** [ADR-001](ADR-001-streamable-http.md) (deployment consequences), [ADR-002](ADR-002-authentication.md) (secret storage)
- **Related:** [ADR-004](ADR-004-durable-object-write-coordinator.md), [Architecture](../architecture.md), [Spike evidence](../evidence/README.md)

## Context

The MVP 0.1 architecture approved on 2026-12-17 assumed one long-running Node.js process in a Docker container, behind Cloudflare Tunnel and a reverse proxy. The owner then chose Cloudflare Workers as the host and asked for a Python implementation to be evaluated.

The spike (issues #13 and #14) found Python Workers viable but costly. It needed a custom lifecycle adapter, an older MCP SDK line and its own token handling. The spike also found that the TypeScript MCP SDK serves stateless Streamable HTTP on Workers without a Durable Object or session state, and that Google service-account authentication works in `workerd` using Web Crypto and `fetch`. These results were obtained in local `workerd`, not in a Cloudflare deployment. The findings are kept as historical evidence in [`docs/architecture/evidence/`](../evidence/README.md), chiefly the [Python Workers technical findings](../evidence/technical-findings.md), the [Phase E evaluation](../evidence/phase-e-architecture-evaluation.md) and the [architecture comparison](../evidence/cloudflare-workers-architecture-comparison.md). The owner approved the TypeScript direction on 2026-12-22.

## Decision

- **Language and runtime:** TypeScript (strict mode) on Cloudflare Workers.
- **MCP:** the official MCP TypeScript SDK over Streamable HTTP, the only transport (ADR-001 unchanged). The server operates statelessly and does not use a Durable Object for MCP sessions. Protocol lifecycle and initialization behaviour follow the protocol versions supported by the pinned SDK version and the version negotiated with each client. The implementation does not assume that an initialization handshake is always required, or that it is never required.
- **Validation:** Zod schemas for every tool input.
- **Endpoint authentication:** bearer token (ADR-002 unchanged).
- **Google integration:** Google Sheets API called with `fetch`. The service-account JWT is signed with Web Crypto (RS256) and exchanged for an access token. The Node.js Google API client is not used.
- **Resource boundary:** spreadsheet ID and worksheet name are fixed configuration (ADR-002 unchanged).
- **Write coordination:** one Durable Object (ADR-004).
- **Secrets:** Cloudflare Worker secrets in deployment. A git-ignored `.dev.vars` file in local development.
- **Development:** run locally with Wrangler on the Workers runtime (`workerd`). The initial phase is local only.
- **Excluded:** Docker application deployment, PostgreSQL, Redis, Cloudflare Tunnel and Caddy. No other infrastructure is introduced.

### Pinned versions

Issue #16 fixed these exact versions (also recorded in [Architecture, section 4](../architecture.md#4-technology-stack)):

- **Runtime**, deployed with the Worker: MCP TypeScript SDK `@modelcontextprotocol/server` 2.6.0; Workers compatibility date 2026-12-17.
- **Development and testing**, never deployed: Node.js 24.24.0 (local toolchain only), TypeScript 7.1.2, Wrangler 4.176.2 with its bundled `workerd` 1.20261217.1, Vitest 5.1.2 and `@cloudflare/vitest-plugin` 1.13.2, which runs the tests inside `workerd`.

The compatibility date is the newest one the pinned `workerd` release supports and changes together with a Wrangler upgrade.

## Consequences

- No container image, server process, reverse proxy or tunnel to operate.
- Requests may run in many isolates. In-memory state (token cache, rate-limit counters) is per isolate and must not be relied on for correctness.
- Process lifecycle concepts such as startup validation and graceful shutdown do not apply as they did for Node.js. Configuration is validated on first use, and recovery after eviction is handled by ADR-004's journal.
- The Durable Object's script, class, binding, namespace and naming scheme must stay stable across deployments so that the journal remains reachable. Renaming, deleting or transferring the class, or another destructive storage change, is a planned and verified migration (ADR-004), not a routine Wrangler configuration edit.
- An approximate per-isolate rate limiter replaces the process-local one. It is **not a global rate limit**: each isolate keeps its own counters, which reset on eviction, so the limit is approximate across isolates and a client spread over several isolates can exceed it. It is a demonstration safeguard, not a production abuse-prevention mechanism. A global limit would need an extra Durable Object call on every request, which is not adopted, and no Durable Object call is added for rate limiting.
- Workers CPU and memory limits apply. Reads should stay bounded to the approved 5,000-row maximum.
- Public deployment, when it happens, uses Cloudflare's HTTPS endpoint. It needs a Workers plan that includes Durable Objects.
- Behaviour across many isolates, eviction and deployments can only be fully verified in a deployed environment.
