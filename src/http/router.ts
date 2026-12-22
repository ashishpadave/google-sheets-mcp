/**
 * Routes an incoming HTTP request to the handler for its path.
 *
 * Routes:
 * - `/mcp`: MCP Streamable HTTP endpoint. Methods, content negotiation and
 *   protocol errors are handled by the MCP SDK.
 * - `GET /health`: liveness check. Touches no external service.
 */
import { mcpHandler } from "../mcp/handler";
import { jsonResponse, methodNotAllowed, notFound } from "./responses";

export const MCP_PATH = "/mcp";

export async function handleRequest(request: Request): Promise<Response> {
  const { pathname } = new URL(request.url);

  switch (pathname) {
    case MCP_PATH:
      return mcpHandler.fetch(request);
    case "/health":
      return request.method === "GET"
        ? jsonResponse(200, { status: "ok" })
        : methodNotAllowed(["GET"]);
    default:
      return notFound();
  }
}
