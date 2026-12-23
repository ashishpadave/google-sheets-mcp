/**
 * Routes an incoming HTTP request to the handler for its path.
 *
 * Routes:
 * - `/mcp`: MCP Streamable HTTP endpoint. Every request, whatever its method,
 *   must pass bearer-token authentication first, then the rate limit.
 *   JSON-RPC batches are refused. After that, methods, content negotiation
 *   and protocol errors are handled by the MCP SDK. Tools use the
 *   configuration and the write coordinator binding in `env`.
 * - `GET /health`: liveness check, without authentication. Touches no
 *   external service.
 */
import { handleMcpRequest } from "../mcp/handler";
import { authenticate } from "./authentication";
import { isBatchRequest } from "./batch";
import { mcpRateLimiter } from "./rate-limit";
import {
  batchNotSupported,
  jsonResponse,
  methodNotAllowed,
  notFound,
  rateLimited,
} from "./responses";

export const MCP_PATH = "/mcp";

export async function handleRequest(
  request: Request,
  env: Env,
): Promise<Response> {
  const { pathname } = new URL(request.url);

  switch (pathname) {
    case MCP_PATH:
      return handleMcpRoute(request, env);
    case "/health":
      return request.method === "GET"
        ? jsonResponse(200, { status: "ok" })
        : methodNotAllowed(["GET"]);
    default:
      return notFound();
  }
}

/**
 * Authentication comes first, so a rejected credential neither uses up the
 * token's allowance nor learns whether it is exhausted. The body is only read
 * after both checks.
 */
async function handleMcpRoute(request: Request, env: Env): Promise<Response> {
  const authentication = await authenticate(request, env);
  if (!authentication.authenticated) {
    return authentication.response;
  }
  const limit = mcpRateLimiter.take(authentication.tokenId);
  if (!limit.allowed) {
    return rateLimited(limit.retryAfterSeconds);
  }
  if (await isBatchRequest(request)) {
    return batchNotSupported();
  }
  return handleMcpRequest(request, env);
}
