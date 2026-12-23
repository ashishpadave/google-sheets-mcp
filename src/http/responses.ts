/**
 * HTTP response helpers for everything answered outside the MCP handler.
 *
 * Error bodies use a stable, machine-readable `code` and a short message.
 * They never echo request content.
 */

export type HttpErrorCode =
  | "NOT_FOUND"
  | "METHOD_NOT_ALLOWED"
  | "UNAUTHENTICATED"
  | "RATE_LIMITED"
  | "BATCH_NOT_SUPPORTED"
  | "CONFIGURATION_ERROR";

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

/** The one answer to every missing, malformed or incorrect credential. */
export function unauthenticated(): Response {
  return errorResponse(
    401,
    "UNAUTHENTICATED",
    "A valid bearer token is required.",
    { "www-authenticate": "Bearer" },
  );
}

/** `Retry-After` is in whole seconds (RFC 9110). */
export function rateLimited(retryAfterSeconds: number): Response {
  return errorResponse(
    429,
    "RATE_LIMITED",
    "Too many requests. Retry after the time in the Retry-After header.",
    { "retry-after": String(retryAfterSeconds) },
  );
}

export function batchNotSupported(): Response {
  return errorResponse(
    400,
    "BATCH_NOT_SUPPORTED",
    "JSON-RPC batches are not supported. Send one message per request.",
  );
}

export function serverNotConfigured(): Response {
  return errorResponse(
    500,
    "CONFIGURATION_ERROR",
    "The server's configuration is missing or invalid.",
  );
}

export function methodNotAllowed(allowed: readonly string[]): Response {
  return errorResponse(405, "METHOD_NOT_ALLOWED", "Method not allowed.", {
    allow: allowed.join(", "),
  });
}
