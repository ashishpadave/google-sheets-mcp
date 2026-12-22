/**
 * Routes an incoming HTTP request to the handler for its path.
 *
 * Routes:
 * - `GET /health`: liveness check. Touches no external service.
 */
import { jsonResponse, methodNotAllowed, notFound } from "./responses";

export async function handleRequest(request: Request): Promise<Response> {
  const { pathname } = new URL(request.url);

  switch (pathname) {
    case "/health":
      return request.method === "GET"
        ? jsonResponse(200, { status: "ok" })
        : methodNotAllowed(["GET"]);
    default:
      return notFound();
  }
}
