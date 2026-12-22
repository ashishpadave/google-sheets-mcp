/**
 * MCP server factory.
 *
 * Called once per request by the Streamable HTTP handler, so every request is
 * served by a fresh instance and no protocol state survives between requests.
 * The CRM tools are registered here in later issues; none exist yet.
 */
import { McpServer } from "@modelcontextprotocol/server";

export const SERVER_INFO = {
  name: "google-sheets-crm-mcp",
  version: "0.0.0",
} as const;

export function createMcpServer(): McpServer {
  return new McpServer(SERVER_INFO);
}
