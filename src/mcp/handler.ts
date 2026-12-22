/**
 * Stateless MCP Streamable HTTP handler (ADR-001, ADR-005).
 *
 * `createMcpHandler` builds a server from the factory for each HTTP request:
 * - Protocol revision 2026-07-28 requests are served on the modern,
 *   per-request path. No initialization handshake is required.
 * - 2025-era requests, including the `initialize` handshake, are served by
 *   the SDK's stateless legacy fallback. No session ID is issued, and the
 *   session operations GET and DELETE are answered with 405.
 *
 * Which path serves a request is decided by the SDK from the request itself,
 * so the Worker makes no assumption about whether a handshake is needed.
 * No Durable Object or other shared state is involved.
 *
 * The handler performs no authentication. Bearer-token authentication, origin
 * checks and rate limiting are added in front of it by later issues.
 */
import { createMcpHandler } from "@modelcontextprotocol/server";
import { createMcpServer } from "./server";

/** Maximum MCP request body: 32 KiB (operational limits, section 3). */
export const MAX_REQUEST_BODY_BYTES = 32 * 1024;

// Module scope is per isolate. The handler keeps no state between requests
// that correctness depends on: each request gets a new server instance.
export const mcpHandler = createMcpHandler(createMcpServer, {
  legacy: "stateless",
  maxRequestBodySize: MAX_REQUEST_BODY_BYTES,
});
