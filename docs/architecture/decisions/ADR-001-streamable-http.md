# ADR-001: Use MCP Streamable HTTP as the MVP transport

- **Status:** Accepted; deployment consequences amended by [ADR-005](ADR-005-typescript-cloudflare-workers.md) (2026-12-22)
- **Date:** 2026-12-17

## Context

The portfolio demonstration is intended to be remotely accessible through a deployed endpoint. The server must be independently testable and must not depend on a particular AI vendor or model.

## Decision

Use the official MCP TypeScript SDK with Streamable HTTP as the only supported transport in the MVP. Run the same HTTP server locally for development and automated protocol tests. Publish it only behind HTTPS ingress in deployment.

Do not add a second stdio transport adapter in the MVP. Local stdio support can be reconsidered if a concrete client compatibility requirement emerges.

## Consequences

- One transport implementation and one deployment model reduce scope.
- MCP Inspector or an equivalent MCP client can test the local HTTP endpoint.
- The server can be deployed behind the portfolio's shared reverse proxy and Cloudflare Tunnel.
- Clients that require stdio-only servers will not connect directly to this MVP.
- Transport authentication and HTTP hardening become explicit implementation responsibilities.

## Amendment — 2026-12-22

The decision itself stands: the official MCP TypeScript SDK with Streamable HTTP as the only MVP transport. [ADR-005](ADR-005-typescript-cloudflare-workers.md) changes the deployment context. The server runs as a Cloudflare Worker, locally under Wrangler, and is not deployed behind the portfolio's reverse proxy or Cloudflare Tunnel. The third consequence above is therefore superseded. The text above is kept as originally recorded.
