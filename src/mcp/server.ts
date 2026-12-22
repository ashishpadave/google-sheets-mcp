/**
 * MCP server factory.
 *
 * Called once per request by the Streamable HTTP handler, so every request is
 * served by a fresh instance and no protocol state survives between requests.
 * Tools receive their dependencies from here and never choose a spreadsheet
 * or worksheet themselves.
 */
import { McpServer } from "@modelcontextprotocol/server";
import type { ContactRepository } from "../application/contacts/contact-repository";
import { registerSearchContactsTool } from "./tools/search-contacts";

export const SERVER_INFO = {
  name: "google-sheets-crm-mcp",
  version: "0.0.0",
} as const;

export interface McpServerDependencies {
  /**
   * The configured contact repository. Resolved when a tool runs, not when
   * the server is built, so invalid configuration fails the tool call with a
   * safe error while discovery still works.
   */
  readonly contactRepository: () => ContactRepository;
}

export function createMcpServer(
  dependencies: McpServerDependencies,
): McpServer {
  const server = new McpServer(SERVER_INFO);
  registerSearchContactsTool(server, dependencies.contactRepository);
  return server;
}
