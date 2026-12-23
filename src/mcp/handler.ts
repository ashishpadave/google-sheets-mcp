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
 * The MCP protocol itself keeps no Durable Object or other shared state.
 *
 * The SDK's factory receives no Worker `env`, so a handler is built per
 * request around that request's dependencies. Building one is cheap and holds
 * nothing that correctness depends on. The contact repository comes from
 * validated configuration only (`getConfig`); callers cannot choose it.
 *
 * Writes are forwarded to the single write coordinator Durable Object
 * (ADR-004), addressed by the configured spreadsheet and worksheet
 * (`getWriteCoordinator`). The Worker never writes to the sheet itself:
 * `search_contacts` reads through the repository, `add_contact` and
 * `enhance_contact` call the coordinator.
 *
 * The handler performs no authentication or rate limiting itself: the router
 * calls it only after `authenticate` (`src/http/authentication.ts`) and the
 * rate limit (`src/http/rate-limit.ts`) have accepted the request, and only
 * for single messages (`src/http/batch.ts`). Origin checks are not
 * implemented yet.
 */
import { createMcpHandler } from "@modelcontextprotocol/server";
import { type AppConfig, getConfig } from "../config/config";
import { getWriteCoordinator } from "../coordinator/identity";
import type { WriteCoordinator } from "../coordinator/write-coordinator-object";
import { getIsolateContactRepository } from "../sheets/google-sheets-contact-repository";
import type { ContactWriter } from "./contact-writer";
import { createMcpServer, type McpServerDependencies } from "./server";

/** Maximum MCP request body: 32 KiB (operational limits, section 3). */
export const MAX_REQUEST_BODY_BYTES = 32 * 1024;

/** An MCP request handler serving the given dependencies. */
export function createMcpRequestHandler(
  dependencies: McpServerDependencies,
): (request: Request) => Promise<Response> {
  return createMcpHandler(() => createMcpServer(dependencies), {
    legacy: "stateless",
    maxRequestBodySize: MAX_REQUEST_BODY_BYTES,
  }).fetch;
}

/**
 * A contact writer that forwards each request, unchanged, to the coordinator
 * object for `config`'s spreadsheet and worksheet. The object validates the
 * request again and returns a plain result (`AddContactResult` or
 * `EnhanceContactResult`).
 */
export function durableObjectContactWriter(
  namespace: DurableObjectNamespace<WriteCoordinator>,
  config: Pick<AppConfig, "spreadsheetId" | "sheetName">,
): ContactWriter {
  const stub = getWriteCoordinator(namespace, config);
  return {
    addContact: (input) => stub.addContact(input),
    enhanceContact: (input) => stub.enhanceContact(input),
  };
}

/** Serves one MCP request with the repository and coordinator in `env`. */
export function handleMcpRequest(
  request: Request,
  env: Env,
): Promise<Response> {
  return createMcpRequestHandler({
    contactRepository: () => getIsolateContactRepository(getConfig(env)),
    contactWriter: () =>
      durableObjectContactWriter(env.WRITE_COORDINATOR, getConfig(env)),
  })(request);
}
