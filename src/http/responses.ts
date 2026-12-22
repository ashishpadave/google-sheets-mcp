/**
 * HTTP response helpers for non-MCP routes.
 *
 * Error bodies use a stable, machine-readable `code` and a short message.
 * They never echo request content.
 */

export type HttpErrorCode = "NOT_FOUND" | "METHOD_NOT_ALLOWED";

export function jsonResponse(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...headers,
    },
  });
}

export function errorResponse(
  status: number,
  code: HttpErrorCode,
  message: string,
  headers: Record<string, string> = {},
): Response {
  return jsonResponse(status, { error: { code, message } }, headers);
}

export function notFound(): Response {
  return errorResponse(404, "NOT_FOUND", "Not found.");
}

export function methodNotAllowed(allowed: readonly string[]): Response {
  return errorResponse(405, "METHOD_NOT_ALLOWED", "Method not allowed.", {
    allow: allowed.join(", "),
  });
}
