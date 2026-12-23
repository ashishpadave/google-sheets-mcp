/**
 * Routes an incoming HTTP request to the handler for its path.
 *
 * Routes:
 * - `/mcp`: MCP Streamable HTTP endpoint. Every request, whatever its method,
 *   must pass bearer-token authentication first. After that, methods, content negotiation and
 *   protocol errors are handled by the MCP SDK. Tools use the configuration
 *   and the write coordinator binding in `env`.
 * - `GET /health`: liveness check, without authentication. Touches no
 *   external service.
 */
import { handleMcpRequest } from "../mcp/handler";
import { authenticate } from "./authentication";
import { jsonResponse, methodNotAllowed, notFound } from "./responses";

export const MCP_PATH = "/mcp";

export async function handleRequest(
  request: Request,
  env: Env,
): Promise<Response> {
  const { pathname } = new URL(request.url);

  switch (pathname) {
    case MCP_PATH:
      return (
        (await authenticate(request, env)) ?? handleMcpRequest(request, env)
      );
    case "/health":
      return request.method === "GET"
        ? jsonResponse(200, { status: "ok" })
        : methodNotAllowed(["GET"]);
    default:
      return notFound();
  }
}
