# ADR-002: Use bearer-token authentication and a restricted Google service identity

- **Status:** Accepted
- **Date:** 2026-12-17

## Context

The MVP is a controlled public portfolio demonstration, not a multi-user SaaS product. It must protect the remote MCP endpoint and limit Google access to one designated spreadsheet.

## Decision

Require a high-entropy bearer token for every remote MCP request. Keep the token in runtime secret configuration and compare it without logging it or exposing it in errors.

Use a dedicated Google service identity with access only to the configured spreadsheet and only the API permissions necessary for the application's read/write operations. The spreadsheet ID and worksheet name are fixed server configuration and cannot be supplied by MCP tool callers.

Use HTTPS at the public ingress. Do not implement per-user OAuth, tenant identities, user-level permissions or an administration UI in this MVP.

## Consequences

- Simple to configure and demonstrate with a compatible MCP client.
- A leaked bearer token grants access to the entire narrow tool surface until rotated.
- The server cannot attribute actions to individual human users.
- This is not suitable as a production multi-user authorization model.
- Credentials must be provisioned and rotated operationally; they must never enter source control or Docker image layers.
