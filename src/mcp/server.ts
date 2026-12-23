/**
 * MCP server factory.
 *
 * Called once per request by the Streamable HTTP handler, so every request is
 * served by a fresh instance and no protocol state survives between requests.
 * Tools receive their dependencies from here and never choose a spreadsheet
 * or worksheet themselves. Reads use the contact repository directly; writes
 * go only through the contact writer (the write coordinator, ADR-004).
 */
import { McpServer } from "@modelcontextprotocol/server";
import type { ContactRepository } from "../application/contacts/contact-repository";
import type { ContactWriter } from "./contact-writer";
import { registerAddContactTool } from "./tools/add-contact";
import { registerEnhanceContactTool } from "./tools/enhance-contact";
import { registerSearchContactsTool } from "./tools/search-contacts";

export const SERVER_INFO = {
  name: "google-sheets-crm-mcp",
  version: "0.0.0",
} as const;

export interface McpServerDependencies {
  /**
   * The configured contact repository. Resolved when a tool runs, not when
   * the server is built, so invalid configuration fails the tool call with a
   * safe error while authenticated discovery still works.
   */
  readonly contactRepository: () => ContactRepository;
  /**
   * The write coordinator, resolved when a write tool runs. Every write tool
   * uses this and never the repository.
   */
  readonly contactWriter: () => ContactWriter;
}

export function createMcpServer(
  dependencies: McpServerDependencies,
): McpServer {
  const server = new McpServer(SERVER_INFO);
  registerSearchContactsTool(server, dependencies.contactRepository);
  registerAddContactTool(server, dependencies.contactWriter);
  registerEnhanceContactTool(server, dependencies.contactWriter);
  return server;
}
